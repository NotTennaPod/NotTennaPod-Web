// A clock for the sync tests that moves only when the test moves it.
import type { Clock } from "../src/util/clock.ts";

/** ManualClock is a clock that moves only by advance; settle lets what is due and what was started run. */
export class ManualClock implements Clock {
  t = 1_000_000;
  /** held: timers due do not run (a timer's turn not yet come while other work goes on). */
  held = false;
  #timers = new Map<number, { at: number; fn: () => void }>();
  #id = 0;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.#id;
    this.#timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(h: unknown) {
    this.#timers.delete(h as number);
  }
  #runDue(): void {
    if (this.held) return;
    const due = [...this.#timers.entries()].filter(([, x]) => x.at <= this.t).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
    for (const [id, x] of due) {
      if (!this.#timers.has(id)) continue;
      this.#timers.delete(id);
      x.fn();
    }
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setImmediate(r));
      this.#runDue();
    }
  }
  /** advance moves the time by ms, running each timer at its own time. */
  async advance(ms: number, stop: () => boolean = () => false): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await this.settle();
      if (stop()) return;
      const next = Math.min(...[...this.#timers.values()].map((x) => x.at));
      if (!(next <= end)) break;
      this.t = Math.max(this.t, next);
    }
    this.t = end;
    await this.settle();
  }
}
