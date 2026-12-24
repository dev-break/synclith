/** Called for every recorded metric. `amount` is what the counter grows by. */
export type EventHook = (
  name: string,
  details: Readonly<{ amount: number } & Record<string, unknown>>,
) => unknown;

/** Called for problems that no caller could handle, because nobody waits for the result. */
export type ErrorHook = (error: unknown, message: string) => unknown;

/** Runs a hook. If it fails, now or later, nothing else is affected. */
export function runHook(hook: () => unknown, onFailure: (error: unknown) => void): void {
  try {
    const result = hook() as { then?: unknown } | null | undefined;
    if (typeof result?.then === 'function') {
      (result as Promise<unknown>).then(undefined, onFailure);
    }
  } catch (error) {
    onFailure(error);
  }
}

export const reportToConsole: ErrorHook = (error, message) =>
  console.error(`Synclith: ${message}`, error);

/**
 * Counts what the server does. The names are the same as in the Python library, so that one
 * dashboard fits both.
 */
export class Metrics {
  readonly #counters = new Map<string, number>();
  readonly #hook: EventHook | undefined;
  readonly #report: ErrorHook;

  constructor(hook: EventHook | undefined, report: ErrorHook) {
    this.#hook = hook;
    this.#report = report;
  }

  record(name: string, amount = 1, details: Readonly<Record<string, unknown>> = {}): void {
    this.#counters.set(name, (this.#counters.get(name) ?? 0) + amount);
    runHook(
      () => this.#hook?.(name, { ...details, amount }),
      (error) => this.#report(error, `the metrics hook failed for "${name}"`),
    );
  }

  /** Counters of this process, for a metrics endpoint. */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.#counters);
  }
}
