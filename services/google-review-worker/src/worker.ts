import { Fault } from './contracts.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { reservationUsd, type Reviewer } from './google.js';

export type Log = (event: string, fields?: Record<string, string | number>) => void;
export class Worker {
  private busy = false;
  private controller: AbortController | undefined;
  private activeId: string | undefined;
  lastTick = Date.now();
  constructor(private readonly store: Store, private readonly reviewer: Reviewer, private readonly config: Config, private readonly log: Log) {}
  interrupt(id: string): void { if (this.activeId === id) this.controller?.abort(); }
  interruptSuperseded(): void { if (this.activeId && this.store.get(this.activeId).state === 'superseded') this.controller?.abort(); }
  stop(): void { this.controller?.abort(); }
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.lastTick = Date.now();
    let id: string | undefined;
    try {
      this.store.renew();
      if (!this.config.enabled) return;
      const pending = this.store.next();
      if (!pending) return;
      const usd = reservationUsd(pending.packet, this.config);
      if (usd > this.config.maxJobUsd) { this.store.finish(pending.id, 'failed', 'JOB_BUDGET_EXCEEDED'); return; }
      const job = this.store.claim(pending.id, usd, this.config.dailyUsd, this.config.dailyCalls);
      if (job.state !== 'running') return;
      id = job.id; this.activeId = id;
      this.controller = new AbortController();
      this.log('review_started', { jobId: id });
      const timeout = setTimeout(() => this.controller?.abort(), this.config.timeoutMs);
      try {
        // Bound even credential discovery or a misbehaving adapter that ignores abort.
        const result = await Promise.race([
          this.reviewer.review(job.packet, this.controller.signal),
          new Promise<never>((_, reject) => this.controller!.signal.addEventListener('abort', () => reject(new Fault('REQUEST_ABORTED', 502)), { once: true })),
        ]);
        const completed = this.store.finish(id, 'completed', null, result);
        this.log('review_finished', { jobId: id, state: completed.state });
      } finally { clearTimeout(timeout); }
    } catch (e) {
      const code = e instanceof Fault ? e.code : 'PROVIDER_OUTCOME_UNKNOWN';
      if (id) {
        // All post-dispatch failures are terminal. Same identity cannot trigger another billed attempt.
        const state = code === 'GOOGLE_AUTH_FAILED' || /^GOOGLE_HTTP_[34]\d\d$/.test(code) ? 'failed' : 'unknown';
        try { this.store.finish(id, state, code); } catch { /* Owner loss: new owner recovers conservatively. */ }
        this.log('review_failed', { jobId: id, code });
      } else if (code !== 'DAILY_BUDGET_EXHAUSTED') this.log('worker_blocked', { code });
    } finally { this.activeId = undefined; this.controller = undefined; this.busy = false; }
  }
}
