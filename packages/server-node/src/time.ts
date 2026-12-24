import { SynclithError } from './errors.js';

/** Timers hold 31 bits. Anything above, `Infinity` included, would run out at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export const timerMs = (ms: number): number => Math.min(ms, MAX_TIMER_MS);

/** Waits for `value`, but no longer than `ms`. */
export async function within<T>(ms: number, value: T | Promise<T>, problem: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SynclithError(problem)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([value, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Wakes up one waiting loop. */
export class Signal {
  #isSet = false;
  #notify: (() => void) | null = null;

  set(): void {
    this.#isSet = true;
    this.#notify?.();
  }

  clear(): void {
    this.#isSet = false;
  }

  /** Waits until the signal is set, but no longer than `ms`. */
  async wait(ms: number): Promise<void> {
    if (this.#isSet) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#notify = null;
        resolve();
      };
      const timer = setTimeout(done, Math.min(ms, MAX_TIMER_MS));
      // Sockets keep the process alive as long as there is somebody to talk to.
      timer.unref();
      this.#notify = done;
    });
  }
}
