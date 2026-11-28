// The views' backoff (2, 4 … 60 s): how long what failed for the connection
// waits before it is asked again (a push, a view's re-read, the media).

/** firstBackoffMs is the first wait. */
export const firstBackoffMs = 2_000;

/** nextBackoff is the wait after one of `previous` ms (0: none yet): doubled from 2 s, a minute at most. */
export function nextBackoff(previous: number): number {
  return Math.min(60_000, previous ? previous * 2 : firstBackoffMs);
}
