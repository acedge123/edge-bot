import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Fault, parsePacket, parseReview } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { GoogleReviewer, reservationUsd } from '../src/google.js';
import { deliverReview, type Tracker } from '../src/handoff.js';
import { loadConfig } from '../src/config.js';
import { config, harness, packet, result, googleEnvelope } from './helpers.js';

test('HTTP admission: auth, disabled, allowlist, body limits and credential tripwire', async t => {
  const h = await harness(); t.after(h.cleanup);
  const post = (data: unknown, token = h.config.token) => fetch(h.url + 'v1/reviews', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  assert.equal((await post(packet(), 'wrong')).status, 401);
  assert.equal((await post(packet({ repository: 'other/repo' }))).status, 403);
  assert.equal((await post(packet({ context: 'x'.repeat(70000) }))).status, 413);
  assert.equal((await post(packet({ context: '-----BEGIN PRIVATE KEY-----' }))).status, 400);
  assert.equal((await post(packet({ files: [{ path: '../escape', patch: '@@ -1 +1 @@\n-a\n+b' }] }))).status, 400);
  assert.equal(h.store.jobs().length, 0);
  h.config.enabled = false;
  assert.equal((await post(packet())).status, 503);
});

test('same candidate deduplicates concurrent submits; conflicting packets fail', async t => {
  const h = await harness(); t.after(h.cleanup);
  const p = packet();
  const replies = await Promise.all(Array.from({ length: 8 }, () => h.client.call('/v1/reviews', p)));
  assert.equal(new Set(replies.map(r => (r.job as { id: string }).id)).size, 1);
  assert.equal(replies.filter(r => !r.duplicate).length, 1);
  await assert.rejects(h.client.call('/v1/reviews', { ...p, context: 'Different context for same identity' }), /REVIEW_API_HTTP_409/);
  await Promise.all([h.worker.tick(), h.worker.tick(), h.worker.tick()]);
  assert.equal(h.store.jobs()[0]!.state, 'completed');
});

test('new commits supersede in-flight work and reject out-of-order old commits', async t => {
  let calls = 0;
  const h = await harness({ review: async (_p, signal) => { calls++; return await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); setTimeout(() => resolve(result()), 100); }); } }); t.after(h.cleanup);
  const first = packet(), old = (await h.client.call('/v1/reviews', first)).job as { id: string };
  const running = h.worker.tick();
  await new Promise(resolve => setTimeout(resolve, 5));
  const newer = packet({ headSha: 'c'.repeat(40), candidateAt: first.candidateAt + 500 });
  await h.client.call('/v1/reviews', newer); await running;
  assert.equal((await h.client.get(old.id)).state, 'superseded');
  await h.worker.tick(); assert.equal(calls, 2);
  const outbox = await h.client.call('/v1/outbox'); assert.equal((outbox.jobs as unknown[]).length, 1);
  assert.throws(() => h.store.enqueue(packet({ headSha: 'd'.repeat(40), candidateAt: first.candidateAt - 1 }), h.config.model, 100), /STALE_CANDIDATE/);
});

test('timeout is terminal unknown; duplicate submission never repeats paid request', async t => {
  let calls = 0;
  const h = await harness({ review: async () => { calls++; return new Promise(() => {}); } }, { timeoutMs: 20 }); t.after(h.cleanup);
  const p = packet(); const first = (await h.client.call('/v1/reviews', p)).job as { id: string };
  await h.worker.tick(); assert.equal((await h.client.get(first.id)).state, 'unknown');
  await h.client.call('/v1/reviews', p); await h.worker.tick(); assert.equal(calls, 1);
  assert.equal((await h.client.get(first.id)).error, 'REQUEST_ABORTED');
});

test('daily reservations survive failures and stop subsequent calls', async t => {
  let calls = 0;
  const h = await harness({ review: async () => { calls++; throw new Error('Authorization: do not log this body'); } }, { dailyCalls: 1 }); t.after(h.cleanup);
  await h.client.call('/v1/reviews', packet()); await h.worker.tick();
  await h.client.call('/v1/reviews', packet({ pr: 2 })); await h.worker.tick();
  assert.equal(calls, 1); assert.equal(h.store.jobs()[1]!.state, 'queued');
  assert.ok(!JSON.stringify(h.logs).includes('Authorization'));
  assert.ok(reservationUsd(packet(), h.config) > 0);
});

test('exclusive durable lease: restart marks in-flight attempt unknown and preserves identity/budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-restart-')), path = join(dir, 'jobs.sqlite');
  const a = new Store(path), b = new Store(path), now = Date.now(), p = packet();
  try {
    a.acquire(now); assert.throws(() => b.acquire(now), /WORKER_ALREADY_ACTIVE/);
    const first = a.enqueue(p, 'gemini-4-argon', 100, now).job;
    a.claim(first.id, 0.5, 1, 2, now);
    b.acquire(now + 300001);
    assert.equal(b.get(first.id).state, 'unknown');
    assert.equal(b.enqueue(p, 'gemini-4-argon', 100).job.id, first.id);
    assert.throws(() => a.renew(now + 300001), /WORKER_LOCK_LOST/);
    assert.equal(b.get(first.id).reservedUsd, 0.5);
  } finally { a.close(); b.close(); await rm(dir, { recursive: true, force: true }); }
});

test('cancelled work cannot later publish successful model response', async t => {
  const h = await harness({ review: async () => { await new Promise(r => setTimeout(r, 40)); return result(); } }); t.after(h.cleanup);
  const job = (await h.client.call('/v1/reviews', packet())).job as { id: string };
  const run = h.worker.tick(); await h.client.call(`/v1/reviews/${job.id}/cancel`, {}); await run;
  assert.equal((await h.client.get(job.id)).state, 'cancelled');
  assert.equal(((await h.client.call('/v1/outbox')).jobs as unknown[]).length, 0);
});

test('Google adapter pins endpoint, excludes thought parts, rejects incomplete/unsafe findings and never retries', async () => {
  const c = config(); let calls = 0;
  const reviewer = new GoogleReviewer(c, async (url, init) => {
    calls++; assert.equal(String(url), 'https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/gemini-4-argon:generateContent');
    const body = JSON.parse(String(init?.body)); assert.equal(body.tools, undefined); assert.equal(body.generationConfig.maxOutputTokens, 8192);
    return Response.json(googleEnvelope());
  });
  const out = await reviewer.review(packet(), new AbortController().signal);
  assert.equal(out.review.findings.length, 1); assert.ok(!JSON.stringify(out).includes('private thought')); assert.equal(calls, 1);
  const invalid = result(); invalid.review.findings[0]!.line = 99;
  await assert.rejects(new GoogleReviewer(c, async () => Response.json(googleEnvelope(invalid))).review(packet(), new AbortController().signal), /INVALID_FINDING_LOCATION/);
  const bad = new GoogleReviewer(c, async () => Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] }));
  await assert.rejects(bad.review(packet(), new AbortController().signal), /GOOGLE_INCOMPLETE_RESPONSE/);
  let failures = 0;
  await assert.rejects(new GoogleReviewer(c, async () => { failures++; return new Response('private provider error', { status: 429 }); }).review(packet(), new AbortController().signal), /GOOGLE_HTTP_429/);
  assert.equal(failures, 1);
});

test('review validator and enabled config fail closed', () => {
  assert.throws(() => parseReview({ ...result().review, findings: [{ ...result().review.findings[0], confidence: 2 }] }, packet()), Fault);
  assert.throws(() => parsePacket(packet({ candidateAt: 1 }), ['example/app'], 64000), /INVALID_INTEGER/);
  assert.throws(() => loadConfig({ REVIEW_ENABLED: 'true', REVIEW_API_TOKEN: 'a'.repeat(40), REVIEW_ALLOWED_REPOSITORIES: 'example/app' }), /CONFIG_GOOGLE_CLOUD_PROJECT/);
});

test('ADC token path sends only authorization; credential failures expose no provider detail', async () => {
  const c = config({ apiKey: undefined });
  let calls = 0;
  const reviewer = new GoogleReviewer(c, async (_url, init) => {
    calls++;
    const headers = init!.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer fixture-adc-access-token');
    assert.equal(headers['x-goog-api-key'], undefined);
    return Response.json(googleEnvelope());
  }, undefined, async () => 'fixture-adc-access-token');
  await reviewer.review(packet(), new AbortController().signal); assert.equal(calls, 1);
  const denied = new GoogleReviewer(c, async () => assert.fail('must not dispatch'), undefined, async () => { throw new Error('credential-private-detail'); });
  await assert.rejects(denied.review(packet(), new AbortController().signal), error => error instanceof Error && error.message === 'GOOGLE_AUTH_FAILED');
});

test('job budget and queue expiry stop dispatch; delivery leases serialize coordinators', async t => {
  let calls = 0;
  const h = await harness({ review: async () => { calls++; return result(); } }, { maxJobUsd: 0.000001 }); t.after(h.cleanup);
  const p = packet(), j = h.store.enqueue(p, h.config.model, 100).job;
  await h.worker.tick(); assert.equal(calls, 0); assert.equal(h.store.get(j.id).error, 'JOB_BUDGET_EXCEEDED');
  const expired = h.store.enqueue(packet({ pr: 2 }), h.config.model, 100, Date.now() - 86400_001).job;
  assert.equal(h.store.claim(expired.id, 0.1, 1, 20).error, 'QUEUE_EXPIRED');
  const ready = h.store.enqueue(packet({ pr: 3 }), h.config.model, 100).job;
  h.store.finish(ready.id, 'completed', null, result());
  h.store.claimDelivery(ready.id, 'owner-one');
  assert.throws(() => h.store.claimDelivery(ready.id, 'owner-two'), /DELIVERY_ALREADY_CLAIMED/);
});

test('a lost comment write with no readback never causes an automatic repost', async t => {
  const h = await harness(); t.after(h.cleanup);
  const j = (await h.client.call('/v1/reviews', packet())).job as { id: string }; await h.worker.tick();
  let posts = 0;
  const tracker: Tracker = { comments: async () => [], add: async () => { posts++; throw new Error('lost before readback'); } };
  const candidate = async () => ({ baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
  const deliver = () => deliverReview(j.id, 'test-coordinator-owner', h.client, tracker, candidate, async () => assert.fail('must not notify'));
  await assert.rejects(deliver(), /lost before readback/);
  await assert.rejects(deliver(), /COMMENT_OUTCOME_REQUIRES_RECONCILIATION/); assert.equal(posts, 1);
});

test('uncertain comment POST reconciles by readback; uncertain notification never repeats automatically', async t => {
  const h = await harness(); t.after(h.cleanup);
  const j = (await h.client.call('/v1/reviews', packet())).job as { id: string };
  await h.worker.tick();
  const comments: { id: string; text: string }[] = []; let posts = 0, notifications = 0;
  const tracker: Tracker = { comments: async () => comments, add: async (_t, text) => { posts++; comments.push({ id: '4-1', text }); throw new Error('response lost after commit'); } };
  const candidate = async () => ({ baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
  const notify = async () => { notifications++; throw new Error('notification transport ambiguous'); };
  const deliver = () => deliverReview(j.id, 'test-coordinator-owner', h.client, tracker, candidate, notify);
  await assert.rejects(deliver(), /response lost/);
  await assert.rejects(deliver(), /transport ambiguous/);
  await assert.rejects(deliver(), /NOTIFICATION_OUTCOME_REQUIRES_RECONCILIATION/);
  assert.equal(posts, 1); assert.equal(notifications, 1);
  assert.equal((await h.client.get(j.id)).receipt?.notification, 'pending');
});

test('stale GitHub candidate blocks ticket comment and Eldric notification', async t => {
  const h = await harness(); t.after(h.cleanup);
  const j = (await h.client.call('/v1/reviews', packet())).job as { id: string }; await h.worker.tick();
  await assert.rejects(deliverReview(j.id, 'test-coordinator-owner', h.client, { comments: async () => [], add: async () => assert.fail('must not post') }, async () => ({ headSha: 'f'.repeat(40), baseSha: 'a'.repeat(40) }), async () => assert.fail('must not notify')), /REVIEW_NOT_CURRENT/);
});
