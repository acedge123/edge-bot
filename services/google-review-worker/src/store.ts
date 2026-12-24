import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Fault, hash, identity, PROMPT_VERSION, type Job, type Packet, type ProviderResult, type Receipt, type State } from './contracts.js';

// One SQLite database on one dedicated persistent volume. No shared Edge Bot state.
export class Store {
  readonly db: DatabaseSync;
  readonly owner = randomUUID();
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, identity TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS service_lock(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, day TEXT NOT NULL, usd REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery_claims(job TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_state ON jobs(json_extract(data,'$.state'));
      CREATE INDEX IF NOT EXISTS jobs_pr ON jobs(json_extract(data,'$.repository'),json_extract(data,'$.pr'));`);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const v = fn(); this.db.exec('COMMIT'); return v; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  private save(job: Job): void { this.db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(job), job.id); }
  jobs(): Job[] { return (this.db.prepare('SELECT data FROM jobs ORDER BY rowid').all() as { data: string }[]).map(r => JSON.parse(r.data) as Job); }
  inState(state: State): Job[] { return (this.db.prepare("SELECT data FROM jobs WHERE json_extract(data,'$.state')=? ORDER BY rowid").all(state) as { data: string }[]).map(r => JSON.parse(r.data) as Job); }
  outbox(after?: string): Job[] {
    const cursor = after
      ? this.db.prepare('SELECT rowid FROM jobs WHERE id=?').get(after) as { rowid: number } | undefined
      : undefined;
    if (after && !cursor) throw new Fault('INVALID_OUTBOX_CURSOR');
    return (this.db.prepare(`SELECT data FROM jobs WHERE rowid > ?
      AND json_extract(data,'$.state')='completed'
      AND COALESCE(json_extract(data,'$.receipt.notification'),'pending') != 'dispatched'
      ORDER BY rowid LIMIT 20`).all(cursor?.rowid ?? 0) as { data: string }[]).map(row => JSON.parse(row.data) as Job);
  }
  get(id: string): Job {
    const row = this.db.prepare('SELECT data FROM jobs WHERE id=?').get(id) as { data: string } | undefined;
    if (!row) throw new Fault('JOB_NOT_FOUND', 404);
    return JSON.parse(row.data) as Job;
  }
  acquire(now = Date.now()): void {
    this.transaction(() => {
      const lock = this.db.prepare('SELECT owner,expires FROM service_lock WHERE id=1').get() as { owner: string; expires: number } | undefined;
      if (lock && lock.owner !== this.owner && lock.expires > now) throw new Fault('WORKER_ALREADY_ACTIVE', 503);
      this.db.prepare('INSERT OR REPLACE INTO service_lock VALUES(1,?,?)').run(this.owner, now + 300000);
      // Never blindly repeat a possibly billed request after a crash.
      for (const job of this.inState('running')) this.finishInside(job, 'unknown', 'RESTART_AFTER_DISPATCH', now);
    });
  }
  renew(now = Date.now()): void {
    const result = this.db.prepare('UPDATE service_lock SET expires=? WHERE id=1 AND owner=? AND expires>?').run(now + 300000, this.owner, now);
    if (result.changes !== 1) throw new Fault('WORKER_LOCK_LOST', 503);
  }
  private assertOwner(now: number): void {
    const r = this.db.prepare('SELECT owner,expires FROM service_lock WHERE id=1').get() as { owner: string; expires: number } | undefined;
    if (!r || r.owner !== this.owner || r.expires <= now) throw new Fault('WORKER_LOCK_LOST', 503);
  }
  enqueue(packet: Packet, model: string, maxQueue: number, now = Date.now()): { job: Job; duplicate: boolean } {
    return this.transaction(() => {
      const key = identity(packet, model);
      const row = this.db.prepare('SELECT data FROM jobs WHERE identity=?').get(key) as { data: string } | undefined;
      const prior = row ? JSON.parse(row.data) as Job : undefined;
      if (prior) {
        if (prior.packetHash !== hash(packet)) throw new Fault('CANDIDATE_PACKET_CHANGED', 409);
        return { job: prior, duplicate: true };
      }
      const previous = (this.db.prepare("SELECT data FROM jobs WHERE json_extract(data,'$.repository')=? AND json_extract(data,'$.pr')=? AND COALESCE(json_extract(data,'$.ref'),'')=?").all(packet.repository, packet.pr, packet.ref ?? '') as { data: string }[]).map(r => JSON.parse(r.data) as Job);
      if (previous.some(j => j.candidateAt >= packet.candidateAt && (j.headSha !== packet.headSha || j.baseSha !== packet.baseSha))) throw new Fault('STALE_CANDIDATE', 409);
      const counts = this.db.prepare("SELECT COUNT(*) AS total,COALESCE(SUM(json_extract(data,'$.state') IN ('queued','running')),0) AS active FROM jobs").get() as { total: number; active: number };
      if (counts.total >= 10000 || counts.active >= maxQueue) throw new Fault('QUEUE_FULL', 503);
      for (const job of previous) if (job.state !== 'cancelled' && job.state !== 'superseded') this.finishInside(job, 'superseded', 'NEWER_CANDIDATE', now);
      const job: Job = {
        id: randomUUID(), identity: key, repository: packet.repository, pr: packet.pr, ...(packet.ref ? { ref: packet.ref } : {}), ticket: packet.ticket,
        baseSha: packet.baseSha, headSha: packet.headSha, candidateAt: packet.candidateAt, packetHash: hash(packet),
        model, promptVersion: PROMPT_VERSION, createdAt: now, updatedAt: now, state: 'queued', error: null,
        reservedUsd: 0, packet, result: null, receipt: null, deliveryAttempts: { comment: false, notification: false },
      };
      this.db.prepare('INSERT INTO jobs VALUES(?,?,?)').run(job.id, key, JSON.stringify(job));
      return { job, duplicate: false };
    });
  }
  next(): Job | undefined {
    const row = this.db.prepare("SELECT data FROM jobs WHERE json_extract(data,'$.state')='queued' ORDER BY rowid LIMIT 1").get() as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Job : undefined;
  }
  claim(id: string, usd: number, dailyUsd: number, dailyCalls: number, now = Date.now()): Job {
    return this.transaction(() => {
      this.assertOwner(now);
      const job = this.get(id);
      if (job.state !== 'queued') throw new Fault('NOT_QUEUED', 409);
      if (now - job.createdAt > 86400_000) { this.finishInside(job, 'failed', 'QUEUE_EXPIRED', now); return job; }
      const day = new Date(now).toISOString().slice(0, 10);
      const total = this.db.prepare('SELECT COUNT(*) AS calls,COALESCE(SUM(usd),0) AS usd FROM reservations WHERE day=?').get(day) as { calls: number; usd: number };
      if (total.calls >= dailyCalls || total.usd + usd > dailyUsd) throw new Fault('DAILY_BUDGET_EXHAUSTED', 429);
      this.db.prepare('INSERT INTO reservations VALUES(?,?,?)').run(job.id, day, usd);
      job.state = 'running'; job.reservedUsd = usd; job.updatedAt = now; this.save(job);
      return job;
    });
  }
  private finishInside(job: Job, state: State, error: string | null, now: number): void {
    job.state = state; job.error = error; job.updatedAt = now; this.save(job);
  }
  finish(id: string, state: State, error: string | null, result: ProviderResult | null = null, now = Date.now()): Job {
    return this.transaction(() => {
      this.assertOwner(now);
      const job = this.get(id);
      if (job.state === 'superseded' || job.state === 'cancelled') return job;
      job.result = result; this.finishInside(job, state, error, now); return job;
    });
  }
  cancel(id: string, now = Date.now()): Job {
    return this.transaction(() => {
      const job = this.get(id);
      if (job.state === 'queued' || job.state === 'running') this.finishInside(job, 'cancelled', 'CANCEL_REQUESTED', now);
      return job;
    });
  }
  claimDelivery(id: string, owner: string, now = Date.now()): void {
    this.transaction(() => {
      if (this.get(id).state !== 'completed') throw new Fault('REVIEW_NOT_CURRENT', 409);
      const prior = this.db.prepare('SELECT owner,expires FROM delivery_claims WHERE job=?').get(id) as { owner: string; expires: number } | undefined;
      if (prior && prior.owner !== owner && prior.expires > now) throw new Fault('DELIVERY_ALREADY_CLAIMED', 409);
      this.db.prepare('INSERT OR REPLACE INTO delivery_claims VALUES(?,?,?)').run(id, owner, now + 120000);
    });
  }
  beginDelivery(id: string, owner: string, step: 'comment' | 'notification'): boolean {
    return this.transaction(() => {
      const lock = this.db.prepare('SELECT owner,expires FROM delivery_claims WHERE job=?').get(id) as { owner: string; expires: number } | undefined;
      if (!lock || lock.owner !== owner || lock.expires <= Date.now()) throw new Fault('DELIVERY_LOCK_LOST', 409);
      const job = this.get(id);
      if (job.state !== 'completed') throw new Fault('REVIEW_NOT_CURRENT', 409);
      if (job.deliveryAttempts[step]) return false;
      job.deliveryAttempts[step] = true; this.save(job); return true;
    });
  }
  receipt(id: string, receipt: Receipt, owner: string): Job {
    return this.transaction(() => {
      const lock = this.db.prepare('SELECT owner,expires FROM delivery_claims WHERE job=?').get(id) as { owner: string; expires: number } | undefined;
      if (!lock || lock.owner !== owner || lock.expires <= Date.now()) throw new Fault('DELIVERY_LOCK_LOST', 409);
      const job = this.get(id);
      if (job.state !== 'completed') throw new Fault('REVIEW_NOT_CURRENT', 409);
      if (job.receipt && job.receipt.commentId !== receipt.commentId) throw new Fault('RECEIPT_CONFLICT', 409);
      job.receipt = receipt; this.save(job); return job;
    });
  }
  close(): void {
    this.db.prepare('DELETE FROM service_lock WHERE owner=?').run(this.owner);
    this.db.close();
  }
}
