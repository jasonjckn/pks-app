/** When to sync: one run at a time, and whatever asks during a run gets one more after it. */
export class Scheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private work: () => Promise<void>;
  private quietMs: number;
  /** `work` handles its own errors. */
  constructor(work: () => Promise<void>, quietMs = 3000) { this.work = work; this.quietMs = quietMs; }

  /** A note changed: sync once nothing has changed for `quietMs`. */
  edited(): void {
    if (this.stopped) return;
    this.cancel();
    this.timer = setTimeout(() => void this.now(), this.quietMs);
  }
  /** Sync at once. Resolves when a run that started after this call has finished. */
  now(): Promise<void> {
    this.cancel();
    if (this.stopped) return Promise.resolve();
    if (this.running) this.again = true;
    else this.running = this.loop().finally(() => { this.running = null; });
    return this.running;
  }
  /** Starts nothing more. A run in progress finishes. */
  stop(): void { this.stopped = true; this.cancel(); }

  private cancel(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; }
  private async loop(): Promise<void> {
    do { this.again = false; await this.work(); } while (this.again && !this.stopped);
  }
}
