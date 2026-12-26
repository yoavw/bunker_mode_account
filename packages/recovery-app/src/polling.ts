// R4b: OPTIONAL, user-enabled, READ-ONLY status refresh after a submission (R4 review section 1). This module only schedules calls of a `read` function that the caller supplies; the caller passes
// `checkStatus` of src/submission.ts, which performs reads only (bundler status queries, chain reads). The poller itself holds no reference to any signer, submitter, outer-transaction or continuation
// function, and nothing here can act on a status: when the status becomes a revert, stale or replaced, it is DISPLAYED and polling stops. It never signs, broadcasts, retransmits, replaces fees or creates a
// continuation. It stops on a terminal reading, when the user disables it, when the page leaves the step, after repeated read failures and after a bounded number of reads.
export interface PollReading { /** a terminal state ends the refresh (shown to the user; never acted upon) */ terminal: string | null; summary: string }
export interface PollTimers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
const realTimers: PollTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
export const POLL_INTERVALS_S = [5, 15, 30, 60] as const;
export const POLL_MAX_READS = 720, POLL_MAX_CONSECUTIVE_ERRORS = 5;

export class StatusPoller {
  private handle: unknown = null; private active = false; private errors = 0; private reads = 0; private epoch = 0;
  /** why the last run ended (null while running or never started) */
  stoppedBecause: string | null = null; lastSummary = ''; readCount = 0;
  constructor(private readonly read: () => Promise<PollReading>, private readonly onChange: () => void, private readonly timers: PollTimers = realTimers) {}
  get running(): boolean { return this.active; }
  start(intervalMs: number): void {
    this.stop(null); this.active = true; this.errors = 0; this.reads = 0; this.stoppedBecause = null; const ep = ++this.epoch;
    const tick = async (): Promise<void> => {
      if (!this.active || ep !== this.epoch) return;
      try {
        const r = await this.read();
        if (!this.active || ep !== this.epoch) return;           // disabled or left while the read was in flight: the result is dropped
        this.errors = 0; this.reads++; this.readCount++; this.lastSummary = r.summary;
        if (r.terminal) { this.finish(`terminal state reached: ${r.terminal}`); return; }
      } catch (e) {
        if (!this.active || ep !== this.epoch) return;
        this.errors++; this.lastSummary = `the last read failed (${e instanceof Error ? e.message.slice(0, 100) : 'error'})`;
        if (this.errors >= POLL_MAX_CONSECUTIVE_ERRORS) { this.finish(`${this.errors} reads in a row failed`); return; }
      }
      if (this.reads >= POLL_MAX_READS) { this.finish('the maximum number of automatic reads was reached'); return; }
      this.onChange(); this.handle = this.timers.set(() => { void tick(); }, intervalMs);
    };
    this.handle = this.timers.set(() => { void tick(); }, 0);
    this.onChange();
  }
  /** user disabled it, or the page left the step */
  stop(reason: string | null): void {
    const was = this.active; this.active = false; this.epoch++; if (this.handle !== null) { this.timers.clear(this.handle); this.handle = null; }
    if (was && reason) { this.stoppedBecause = reason; this.onChange(); }
  }
  private finish(reason: string): void { this.active = false; this.epoch++; this.handle = null; this.stoppedBecause = reason; this.onChange(); }
}
