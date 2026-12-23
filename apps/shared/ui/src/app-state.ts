import type { InjectionKey } from 'vue';
import { inject, ref, shallowRef } from 'vue';
import { ApiError, api } from './api.js';
import { recorder } from './recorder.js';
import type { ReferenceGateway, SessionInfo } from './types.js';

export interface DemoConfig {
  mode: 'baseline' | 'optimized';
  counterpartUrl: string | null;
  latencyMs: number;
}

export type Phase = 'starting' | 'signed-out' | 'loading' | 'ready' | 'failed';

/** Session handling shared by both applications. */
export class AppState {
  readonly phase = ref<Phase>('starting');
  readonly session = shallowRef<SessionInfo | null>(null);
  readonly config = shallowRef<DemoConfig | null>(null);
  readonly failure = ref<string | null>(null);

  /** Counts attempts to enter. One that was overtaken must not change anything any more. */
  #attempt = 0;

  constructor(readonly gateway: ReferenceGateway) {}

  async start(): Promise<void> {
    void this.loadConfig();
    recorder.beginRun('Page load', 0);
    await this.#enter(() => api<SessionInfo>('/session'));
  }

  async signIn(userId: string): Promise<void> {
    recorder.beginRun('Sign-in', performance.now());
    await this.#enter(() => api('/session', { method: 'POST', body: { userId } }));
  }

  async signOut(): Promise<void> {
    // Clear the screen first. Whatever the server says, the data must not stay visible.
    this.#attempt += 1;
    this.session.value = null;
    this.phase.value = 'signed-out';
    await this.gateway.close();
    await api('/session', { method: 'DELETE' }).catch(() => undefined);
  }

  /** The session ended somewhere else: expired, or changed in another tab. */
  async sessionChanged(): Promise<void> {
    if (this.phase.value === 'signed-out' || this.phase.value === 'starting') return;
    this.session.value = null;
    this.phase.value = 'starting';
    await this.gateway.close();
    await this.#enter(() => api<SessionInfo>('/session'));
  }

  /** Reads role and permissions again without interrupting the user. */
  async refreshSession(): Promise<void> {
    const session = await api<SessionInfo>('/session').catch(() => null);
    if (session && this.session.value?.user.id === session.user.id) this.session.value = session;
  }

  async loadConfig(): Promise<void> {
    this.config.value = await api<DemoConfig>('/config').catch(() => null);
  }

  async setLatency(milliseconds: number): Promise<void> {
    await api('/lab/latency', { method: 'PUT', body: { milliseconds } });
    await this.loadConfig();
  }

  async retry(): Promise<void> {
    recorder.beginRun('Page load', performance.now());
    await this.#enter(() => api<SessionInfo>('/session'));
  }

  async #enter(request: () => Promise<SessionInfo>): Promise<void> {
    const attempt = ++this.#attempt;
    this.failure.value = null;
    try {
      const session = await request();
      if (attempt !== this.#attempt) return;
      this.session.value = session;
      this.phase.value = 'loading';
      await this.gateway.open(session);
      if (attempt !== this.#attempt) return;
      this.phase.value = 'ready';
      void recorder.finishRun(
        () => this.#untilVerified(),
        () => this.gateway.datasets.value,
      );
    } catch (error) {
      // Signing out while the data is loading closes the gateway, which fails this attempt.
      // That is no reason to show an error to somebody who has just signed out.
      if (attempt !== this.#attempt) return;
      if (error instanceof ApiError && error.status === 401) {
        this.phase.value = 'signed-out';
        return;
      }
      this.failure.value = error instanceof Error ? error.message : String(error);
      this.phase.value = 'failed';
    }
  }

  async #untilVerified(): Promise<boolean> {
    const deadline = performance.now() + 10_000;
    while (!this.gateway.verified.value) {
      if (performance.now() > deadline || this.phase.value !== 'ready') return false;
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
    return true;
  }
}

export const appKey: InjectionKey<AppState> = Symbol('app');

export function useApp(): AppState {
  const app = inject(appKey);
  if (!app) throw new Error('App state is missing');
  return app;
}

export function useReference(): ReferenceGateway {
  return useApp().gateway;
}
