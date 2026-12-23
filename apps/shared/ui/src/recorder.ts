import { nextTick, reactive, shallowReactive } from 'vue';
import type { DatasetRow } from './types.js';

export type EntryKind = 'request' | 'notice' | 'update' | 'connection' | 'step' | 'error';

export interface TimelineEntry {
  readonly id: number;
  /** Milliseconds since navigation started. */
  readonly at: number;
  readonly kind: EntryKind;
  readonly title: string;
  readonly detail: string;
  readonly durationMs: number | null;
  readonly bytes: number | null;
}

/** One preparation of the interface: a page load or a sign-in. */
export interface Run {
  readonly id: string;
  readonly kind: 'Page load' | 'Sign-in';
  readonly startedAt: number;
  /** From navigation or click until the interface was painted with all reference data. */
  readonly readyMs: number;
  /** From requesting reference data until all of it was usable. */
  readonly dataMs: number;
  /** From navigation or click until all data was known to match the server. */
  readonly verifiedMs: number | null;
  /** Reference data only. */
  readonly requests: number;
  readonly bytes: number;
  readonly fromCache: number;
  readonly downloaded: number;
}

export interface Traffic {
  requests: number;
  bytes: number;
  durationMs: number;
}

const RUNS_KEY = 'halden:runs';
const MAX_ENTRIES = 400;

/**
 * Measures both applications with the same code. Everything comes from the browser's
 * Resource Timing and `performance.now()`; nothing is estimated.
 */
class Recorder {
  readonly timeline = shallowReactive<TimelineEntry[]>([]);
  readonly runs = reactive<Run[]>(readRuns());
  #nextId = 1;
  #current: { kind: Run['kind']; start: number; opened: number } | null = null;

  constructor() {
    performance.setResourceTimingBufferSize(5000);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
        const { pathname } = new URL(entry.name);
        if (!pathname.startsWith('/api/')) continue;
        const server = entry.serverTiming.find(({ name }) => name === 'app')?.duration;
        this.add({
          at: entry.startTime,
          kind: 'request',
          title: pathname.slice('/api'.length),
          detail:
            (entry.responseStatus >= 400 ? `Status ${entry.responseStatus}. ` : '') +
            (server === undefined ? '' : `Server ${server.toFixed(1)} ms`),
          durationMs: entry.duration,
          bytes: entry.transferSize,
        });
      }
    }).observe({ type: 'resource', buffered: true });
  }

  add(entry: Omit<TimelineEntry, 'id' | 'durationMs' | 'bytes'> & Partial<TimelineEntry>): void {
    const complete = { durationMs: null, bytes: null, ...entry, id: this.#nextId++ };
    // Requests are reported when they end but belong where they started.
    let index = this.timeline.length;
    while (index > 0 && this.timeline[index - 1]!.at > complete.at) index -= 1;
    this.timeline.splice(index, 0, complete);
    if (this.timeline.length > MAX_ENTRIES) this.timeline.shift();
  }

  note(kind: EntryKind, title: string, detail = '', at = performance.now()): void {
    this.add({ at, kind, title, detail });
  }

  beginRun(kind: Run['kind'], start: number): void {
    this.#current = { kind, start, opened: performance.now() };
  }

  /** Records the run once the interface has been painted and the data verified. */
  async finishRun(verified: () => Promise<boolean>, rows: () => DatasetRow[]): Promise<void> {
    const run = this.#current;
    if (!run) return;
    this.#current = null;
    const fromCache = rows().filter(({ source }) => source === 'cache').length;
    const usableAt = performance.now();
    await painted();
    const readyAt = performance.now();
    this.note(
      'step',
      'Interface ready',
      `${Math.round(readyAt - run.start)} ms after start`,
      readyAt,
    );
    const confirmed = await verified();
    const verifiedAt = confirmed ? performance.now() : null;
    if (verifiedAt !== null) {
      this.note(
        'step',
        'Reference data verified',
        `${Math.round(verifiedAt - run.start)} ms after start`,
      );
    }
    // Resource Timing entries arrive slightly later than the responses themselves.
    await pause(150);
    const traffic = this.traffic(run.start, verifiedAt ?? performance.now());
    this.runs.unshift({
      id: `${Math.round(performance.timeOrigin + run.start)}`,
      kind: run.kind,
      startedAt: performance.timeOrigin + run.start,
      readyMs: readyAt - run.start,
      dataMs: usableAt - run.opened,
      verifiedMs: verifiedAt === null ? null : verifiedAt - run.start,
      requests: traffic.requests,
      bytes: traffic.bytes,
      fromCache,
      downloaded: rows().filter(
        ({ updatedAt }) => updatedAt !== null && updatedAt >= performance.timeOrigin + run.start,
      ).length,
    });
    this.runs.splice(20);
    sessionStorage.setItem(RUNS_KEY, JSON.stringify(this.runs));
  }

  /** Reference data traffic between two moments. */
  traffic(from: number, to = performance.now()): Traffic {
    const entries = (
      performance.getEntriesByType('resource') as PerformanceResourceTiming[]
    ).filter(
      ({ name, startTime }) =>
        /\/api\/(reference|synclith)\//.test(name) && startTime >= from && startTime <= to,
    );
    return {
      requests: entries.length,
      bytes: entries.reduce((sum, { transferSize }) => sum + transferSize, 0),
      durationMs: to - from,
    };
  }

  clearRuns(): void {
    this.runs.splice(0);
    sessionStorage.removeItem(RUNS_KEY);
  }
}

function readRuns(): Run[] {
  try {
    return JSON.parse(sessionStorage.getItem(RUNS_KEY) ?? '[]') as Run[];
  } catch {
    return [];
  }
}

/** Resolves after the next frame has been painted. Hidden tabs do not paint. */
export async function painted(): Promise<void> {
  await nextTick();
  if (document.visibilityState === 'hidden') return;
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(null);
    });
  });
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const recorder = new Recorder();
