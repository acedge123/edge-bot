import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Fault, parsePacket, type Job } from './contracts.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Worker } from './worker.js';

function authorized(request: IncomingMessage, token: string): boolean {
  const given = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
async function body(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > limit) throw new Fault('BODY_TOO_LARGE', 413);
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new Fault('INVALID_JSON'); }
}
export function publicJob(job: Job): Omit<Job, 'packet'> {
  const { packet: _, ...rest } = job; return rest;
}
export function serverFor(store: Store, worker: Worker, config: Config) {
  const server = createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        const healthy = Date.now() - worker.lastTick < config.timeoutMs + 30000;
        return reply(healthy ? 200 : 503, { status: healthy ? 'ok' : 'stalled', enabled: config.enabled });
      }
      if (!authorized(req, config.token)) return reply(401, { error: 'UNAUTHORIZED' });
      if (req.method === 'POST' && req.url === '/v1/reviews') {
        if (!config.enabled) throw new Fault('REVIEWS_DISABLED', 503);
        const packet = parsePacket(await body(req, config.maxPacketBytes), config.repositories, config.maxPacketBytes);
        const { job, duplicate } = store.enqueue(packet, config.model, config.maxQueue);
        // Enqueueing may supersede a running request; abort locally without accepting late results.
        worker.interruptSuperseded();
        return reply(duplicate ? 200 : 202, { job: publicJob(job), duplicate });
      }
      const outbox = /^\/v1\/outbox(?:\?after=([a-f0-9-]{36}))?$/.exec(req.url ?? '');
      if (req.method === 'GET' && outbox) {
        const jobs = store.outbox(outbox[1]);
        return reply(200, { jobs: jobs.map(j => ({ id: j.id, ticket: j.ticket, headSha: j.headSha, state: j.state })), next: jobs.length === 20 ? jobs.at(-1)?.id : null });
      }
      const route = /^\/v1\/reviews\/([a-f0-9-]{36})(?:\/(cancel|delivery-claim|delivery-step|receipt))?$/.exec(req.url ?? '');
      if (!route?.[1]) throw new Fault('NOT_FOUND', 404);
      const id = route[1];
      if (req.method === 'GET' && !route[2]) return reply(200, { job: publicJob(store.get(id)) });
      if (req.method === 'POST' && route[2] === 'cancel') {
        const job = store.cancel(id); worker.interrupt(id); return reply(200, { job: publicJob(job) });
      }
      if (req.method === 'POST' && (route[2] === 'delivery-claim' || route[2] === 'delivery-step' || route[2] === 'receipt')) {
        const v = await body(req, 2000) as Record<string, unknown>;
        if (!v || typeof v.owner !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(v.owner)) throw new Fault('INVALID_DELIVERY_OWNER');
        if (route[2] === 'delivery-claim') { store.claimDelivery(id, v.owner); return reply(200, { claimed: true }); }
        if (route[2] === 'delivery-step') {
          if (v.step !== 'comment' && v.step !== 'notification') throw new Fault('INVALID_DELIVERY_STEP');
          return reply(200, { first: store.beginDelivery(id, v.owner, v.step) });
        }
        if (typeof v.commentId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(v.commentId) || !['pending', 'dispatched'].includes(String(v.notification))) throw new Fault('INVALID_RECEIPT');
        const job = store.receipt(id, { commentId: v.commentId, notification: v.notification as 'pending' | 'dispatched', recordedAt: Date.now() }, v.owner);
        return reply(200, { job: publicJob(job) });
      }
      throw new Fault('NOT_FOUND', 404);
    } catch (e) { reply(e instanceof Fault ? e.status : 500, { error: e instanceof Fault ? e.code : 'INTERNAL_ERROR' }); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
  return server;
}
