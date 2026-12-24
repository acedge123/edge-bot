import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { GoogleReviewer } from '../src/google.js';
import { Store } from '../src/store.js';
import { Client } from '../src/client.js';
import { config, harness, createServer, listen, close, googleEnvelope, packet } from './helpers.js';
const exec = promisify(execFile);

test('real service process boots disabled, recovers an interrupted attempt, and preserves it through restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'review-process-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'reviews.sqlite');
  const seed = new Store(database); seed.acquire();
  const job = seed.enqueue(packet(), 'gemini-4-argon', 100).job;
  seed.claim(job.id, 0.2, 1, 20); seed.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const process = spawn(globalThis.process.execPath, [resolve('dist/src/main.js')], {
      env: { ...globalThis.process.env, REVIEW_ENABLED: 'false', REVIEW_API_TOKEN: config().token, REVIEW_ALLOWED_REPOSITORIES: 'example/app', REVIEW_DATABASE_PATH: database, PORT: '0', GOOGLE_CREDENTIALS_JSON: '', GOOGLE_API_KEY: '', GOOGLE_APPLICATION_CREDENTIALS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { if (process.exitCode === null) process.kill('SIGKILL'); });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Service failed to become ready on boot ${attempt + 1}`)), 5000);
      process.stdout.on('data', chunk => {
        for (const line of String(chunk).trim().split('\n')) {
          const event = JSON.parse(line);
          if (event.event === 'review_service_ready') { clearTimeout(timer); resolve(`http://127.0.0.1:${event.port}/`); }
        }
      });
      process.once('exit', () => { clearTimeout(timer); reject(new Error('Service exited before readiness')); });
    });
    const health = await (await fetch(url + 'healthz')).json() as { enabled: boolean };
    assert.equal(health.enabled, false);
    const client = new Client(url, config().token);
    assert.equal((await client.get(job.id)).state, 'unknown');
    await assert.rejects(client.call('/v1/reviews', packet()), /REVIEW_API_HTTP_503/);
    const exited = once(process, 'exit'); process.kill('SIGTERM'); await exited;
  }
});

for (const source of ['PR', 'Lovable branch', 'local harness']) {
  test(`E2E: ${source} → Google → automatic Eldric dispatch → durable receipt`, async t => {
    const p = packet(); let googleCalls = 0;
    if (source === 'Lovable branch') p.ref = 'refs/heads/lovable';
    if (source === 'local harness') {
      p.repository = 'fellowship-local/harness';
      p.ref = 'refs/fellowship-review/TGEBOT-19';
    }
    if (p.ref) p.pr = 0;
    let liveHead: string | undefined;
    const comments: { id: string; text: string; deleted: boolean }[] = [], notifications: string[][] = [];
    const platform = createServer(async (req, res) => {
      let bytes = ''; for await (const chunk of req) bytes += String(chunk);
      const data = bytes ? JSON.parse(bytes) : {};
      const reply = (value: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.url === '/google') {
        googleCalls++;
        assert.equal(data.tools, undefined);
        const captured = JSON.parse(data.contents[0].parts[0].text);
        assert.equal(captured.headSha, p.headSha); assert.equal(captured.baseSha, p.baseSha);
        return reply(googleEnvelope());
      }
      if (req.url === '/tracker') {
        if (data.action === 'issues.get') return reply({ ok: true, data: { idReadable: p.ticket, comments } });
        assert.equal(data.action, 'comments.add'); assert.equal(data.params.issueId, p.ticket);
        comments.push({ id: '4-123', text: data.params.text, deleted: false }); return reply({ ok: true, data: { id: '4-123' } });
      }
      if (req.url === '/notify') { if (data.args[0] === 'send') notifications.push(data.args); return reply({ sent: true }); }
      if (req.url === '/gh') {
        const path = data.path as string;
        if (path.includes('/git/ref/')) return reply({ ref: p.ref, object: { type: 'commit', sha: liveHead ?? p.headSha } });
        if (path.endsWith('/files?per_page=100')) return reply([{ filename: p.files[0]!.path, patch: p.files[0]!.patch, additions: 1, deletions: 1 }]);
        if (path.endsWith('/check-runs?per_page=100')) return reply({ total_count: 1, check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/example/app/actions/runs/123' }] });
        if (path.endsWith('/status')) return reply({ state: 'success', total_count: 0, statuses: [] });
        return reply({ state: 'open', changed_files: 1, updated_at: new Date(p.candidateAt).toISOString(), base: { sha: p.baseSha }, head: { sha: p.headSha } });
      }
      res.writeHead(404); res.end();
    });
    const platformUrl = await listen(platform); t.after(() => close(platform));
    const reviewer = new GoogleReviewer(config(), async (_url, init) => fetch(platformUrl + 'google', init));
    const h = await harness(reviewer, { repositories: [p.repository] }); t.after(h.cleanup);
    const bin = join(h.directory, 'bin'); await mkdir(bin);
    const common = `const r = await fetch(process.env.FIXTURE_PLATFORM + ROUTE, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(DATA)}); if(!r.ok) process.exit(1); console.log(await r.text());`;
    await writeFile(join(bin, 'gh'), `#!/usr/bin/env node\nconst ROUTE='gh'; const DATA={path:process.argv[3]}; ${common}\n`, { mode: 0o700 });
    await writeFile(join(bin, 'fellowship'), `#!/usr/bin/env node\nconst ROUTE='notify'; const DATA={args:process.argv.slice(2)}; ${common}\n`, { mode: 0o700 });
    const tracker = join(h.directory, 'repo-c-helper.mjs');
    await writeFile(tracker, `const ROUTE='tracker'; const DATA={action:process.argv[2], params:JSON.parse(process.argv[4])}; ${common}\n`);
    const criteria = join(h.directory, 'acceptance.txt'), context = join(h.directory, 'context.txt'), capture = join(h.directory, 'packet.json');
    await writeFile(criteria, p.acceptanceCriteria); await writeFile(context, p.context);
    const cli = resolve('dist/src/client.js'), checkout = join(h.directory, 'checkout'), routes = join(h.directory, 'routes.json');
    await writeFile(routes, JSON.stringify({ [p.ticket]: 'fixture-team' }));
    const env = { ...process.env, PATH: bin + ':' + process.env.PATH, FIXTURE_PLATFORM: platformUrl, REVIEW_WORKER_URL: h.url, REVIEW_API_TOKEN: h.config.token, REVIEW_YOUTRACK_HELPER: tracker, REVIEW_ELDRIC_ROUTES: routes, REVIEW_HARNESS_GIT_DIR: checkout, REVIEW_DELIVERY_OWNER: 'fixture-coordinator-owner' };
    const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { env, timeout: 15000 });
    if (p.ref) {
      const git = async (...args: string[]) => (await exec('git', ['-C', checkout, ...args])).stdout.trim();
      await mkdir(join(checkout, 'src'), { recursive: true });
      await git('init', '-q');
      await git('config', 'user.email', 'fixture@example.invalid');
      await git('config', 'user.name', 'Review test');
      const file = join(checkout, 'src/cart.ts');
      await writeFile(file, 'export const valid = (n) => n >= 0;\n');
      await git('add', 'src/cart.ts'); await git('commit', '-qm', 'Base'); p.baseSha = await git('rev-parse', 'HEAD');
      await writeFile(file, 'export const valid = (n) => true;\n');
      await git('add', 'src/cart.ts'); await git('commit', '-qm', 'Candidate'); p.headSha = await git('rev-parse', 'HEAD');
      await git('update-ref', p.ref, p.headSha);
      await run('revision-packet', p.repository, p.ref, p.baseSha, p.ticket, checkout, criteria, context, capture);
      if (source === 'Lovable branch') {
        liveHead = p.baseSha;
        await assert.rejects(run('submit', capture), /CANDIDATE_MOVED/);
        liveHead = undefined;
      }
    } else {
      await run('packet', p.repository, String(p.pr), p.ticket, criteria, capture, context);
    }
    const captured = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(captured.headSha, p.headSha); assert.match(captured.ciEvidence, p.ref ? /TypeScript/ : /unit/);
    if (p.ref) {
      await assert.rejects(h.client.call('/v1/reviews', {
        ...captured, ref: source === 'local harness' ? 'refs/heads/main' : 'refs/fellowship-review/TGEBOT-19',
      }), /REVIEW_API_HTTP_400/);
      if (source === 'local harness') await assert.rejects(h.client.call('/v1/reviews', {
        ...captured, pr: 1, ref: undefined,
      }), /REVIEW_API_HTTP_400/);
    }
    const submitted = JSON.parse((await run('submit', capture)).stdout) as { id: string; duplicate: boolean };
    assert.equal(submitted.duplicate, false);
    await h.worker.tick(); assert.equal(googleCalls, 1);
    await run('watch-once');
    await run('watch-once');
    assert.equal(comments.length, 1); assert.equal(notifications.length, 1);
    assert.match(comments[0]!.text, /Static analysis only/);
    if (p.ref) assert.ok(comments[0]!.text.includes(p.ref));
    assert.ok(comments[0]!.text.includes(p.headSha)); assert.match(comments[0]!.text, /Confirm with: Assert valid\(-1\) is false/);
    assert.equal(notifications[0]![0], 'send'); assert.equal(notifications[0]![2], 'Eldric');
    assert.ok(notifications[0]![3]!.includes(p.ticket));
    const receipt = (await h.client.get(submitted.id)).receipt;
    assert.equal(receipt?.commentId, '4-123'); assert.equal(receipt.notification, 'dispatched');
    assert.equal(((await h.client.call('/v1/outbox')).jobs as unknown[]).length, 0);
    // Reopen the physical database in a second reader: actual disk persistence, not an in-memory fake.
    const reader = new Store(h.config.database);
    try { assert.deepEqual(reader.get(submitted.id).receipt, receipt); } finally { reader.close(); }
    const duplicate = JSON.parse((await run('submit', capture)).stdout);
    assert.equal(duplicate.id, submitted.id); assert.equal(duplicate.duplicate, true);
    await h.worker.tick(); assert.equal(googleCalls, 1);
    assert.ok(!JSON.stringify(h.logs).includes(h.config.token));
  });
}
