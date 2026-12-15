// The time the sync loop and the export's waits run on: the browser's, or a
// test's, which moves only when the test moves it.

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** sleep waits ms on the clock; an abort ends it early. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const done = () => {
      clock.clearTimeout(h);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const h = clock.setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
