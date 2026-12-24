import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Fault, type Job, type Packet } from './contracts.js';
import { boundedJson } from './google.js';
import { deliverReview, type Comment, type ReviewApi, type Tracker } from './handoff.js';

const exec = promisify(execFile);
export class Client implements ReviewApi {
  constructor(private readonly base: string, private readonly token: string) {
    const u = new URL(base);
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/' ||
      !(u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname.endsWith('.railway.internal'))))) throw new Fault('INVALID_WORKER_URL');
  }
  async call(path: string, data?: unknown): Promise<Record<string, unknown>> {
    const r = await fetch(new URL(path, this.base), {
      method: data === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) { await r.body?.cancel(); throw new Fault(`REVIEW_API_HTTP_${r.status}`, r.status); }
    return await boundedJson(r, 1_000_000) as Record<string, unknown>;
  }
  async get(id: string): Promise<Job> { return (await this.call(`/v1/reviews/${id}`)).job as Job; }
  async claim(id: string, owner: string): Promise<void> { await this.call(`/v1/reviews/${id}/delivery-claim`, { owner }); }
  async begin(id: string, owner: string, step: 'comment' | 'notification'): Promise<boolean> { return (await this.call(`/v1/reviews/${id}/delivery-step`, { owner, step })).first === true; }
  async receipt(id: string, owner: string, commentId: string, notification: 'pending' | 'dispatched'): Promise<void> { await this.call(`/v1/reviews/${id}/receipt`, { owner, commentId, notification }); }
}
export async function ghJson(path: string): Promise<unknown> {
  const { stdout } = await exec('gh', ['api', path], { timeout: 20000, maxBuffer: 2_000_000 });
  return JSON.parse(stdout) as unknown;
}
async function current(repository: string, pr: number): Promise<{ baseSha: string; headSha: string }> {
  const p = await ghJson(`repos/${repository}/pulls/${pr}`) as { state: string; base: { sha: string }; head: { sha: string } };
  if (p.state !== 'open') throw new Fault('PR_NOT_OPEN');
  return { baseSha: p.base.sha, headSha: p.head.sha };
}
export async function buildPacket(repository: string, pr: number, ticket: string, criteriaPath: string, contextPath?: string): Promise<Packet> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !Number.isSafeInteger(pr) || pr < 1) throw new Fault('INVALID_PR');
  const first = await ghJson(`repos/${repository}/pulls/${pr}`) as { state: string; changed_files: number; updated_at: string; base: { sha: string }; head: { sha: string } };
  if (first.state !== 'open' || first.changed_files > 100) throw new Fault('PR_UNSUPPORTED');
  const raw = await ghJson(`repos/${repository}/pulls/${pr}/files?per_page=100`) as { filename: string; patch?: string; additions: number; deletions: number }[];
  if (raw.length !== first.changed_files || !raw.length || raw.some(f => !f.patch)) throw new Fault('INCOMPLETE_DIFF');
  // GitHub omits/truncates some patches. Reject missing changed lines rather than silently review a subset.
  if (raw.some(f => f.patch!.split('\n').filter(s => s.startsWith('+')).length !== f.additions || f.patch!.split('\n').filter(s => s.startsWith('-')).length !== f.deletions)) throw new Fault('INCOMPLETE_DIFF');
  const ci = await ghJson(`repos/${repository}/commits/${first.head.sha}/check-runs?per_page=100`) as { total_count: number; check_runs: { name: string; status: string; conclusion: string | null; html_url: string }[] };
  if (ci.total_count > 100) throw new Fault('INCOMPLETE_CI');
  const status = await ghJson(`repos/${repository}/commits/${first.head.sha}/status`) as { state: string; statuses: { context: string; state: string; target_url: string | null }[]; total_count: number };
  if (status.total_count > 100) throw new Fault('INCOMPLETE_CI');
  const last = await current(repository, pr);
  if (last.baseSha !== first.base.sha || last.headSha !== first.head.sha) throw new Fault('PR_CHANGED_DURING_CAPTURE', 409);
  return {
    repository: repository.toLowerCase(), pr, ticket, baseSha: first.base.sha, headSha: first.head.sha,
    candidateAt: Date.parse(first.updated_at), acceptanceCriteria: await readFile(criteriaPath, 'utf8'),
    files: raw.map(f => ({ path: f.filename, patch: f.patch! })),
    context: contextPath ? await readFile(contextPath, 'utf8') : 'No additional repository instructions or file context supplied. Report this limitation.',
    ciEvidence: JSON.stringify({ source: 'GitHub API for exact head; not model-executed tests', checks: ci.check_runs, status }),
  };
}
class RepoCTracker implements Tracker {
  constructor(private readonly helper: string) { if (!isAbsolute(helper)) throw new Fault('HELPER_MUST_BE_ABSOLUTE'); }
  private async call(action: string, params: object): Promise<unknown> {
    const { stdout } = await exec(process.execPath, [this.helper, action, '--params-json', JSON.stringify(params)], { timeout: 20000, maxBuffer: 1_000_000 });
    const value = JSON.parse(stdout) as { ok: boolean; data: unknown };
    if (!value.ok) throw new Fault('YOUTRACK_CALL_FAILED', 502);
    return value.data;
  }
  async comments(ticket: string): Promise<Comment[]> {
    const issue = await this.call('issues.get', { issueId: ticket, fields: 'idReadable,comments(id,text,deleted)' }) as { idReadable: string; comments: { id: string; text: string; deleted?: boolean }[] };
    if (issue.idReadable !== ticket || !Array.isArray(issue.comments)) throw new Fault('YOUTRACK_INVALID_RESPONSE', 502);
    return issue.comments.filter(c => !c.deleted);
  }
  async add(ticket: string, text: string): Promise<void> { await this.call('comments.add', { issueId: ticket, text }); }
}
async function main(): Promise<void> {
  const [action, ...args] = process.argv.slice(2);
  const env = (name: string) => { const v = process.env[name]; if (!v) throw new Fault(`CONFIG_${name}`); return v; };
  if (action === 'packet') {
    const [repo, pr, ticket, criteria, output, context] = args;
    if (!repo || !pr || !ticket || !criteria || !output) throw new Fault('USE_packet_REPO_PR_TICKET_CRITERIA_OUTPUT_OPTIONAL_CONTEXT');
    const packet = await buildPacket(repo, Number(pr), ticket, criteria, context);
    await writeFile(output, JSON.stringify(packet, null, 2) + '\n', { mode: 0o600 }); return;
  }
  const client = new Client(env('REVIEW_WORKER_URL'), env('REVIEW_API_TOKEN'));
  if (action === 'submit' && args[0]) {
    const reply = await client.call('/v1/reviews', JSON.parse(await readFile(args[0], 'utf8')) as unknown);
    const job = reply.job as Job;
    console.log(JSON.stringify({ id: job.id, state: job.state, duplicate: reply.duplicate }));
  } else if (action === 'status' && args[0]) {
    const j = await client.get(args[0]); console.log(JSON.stringify({ id: j.id, state: j.state, error: j.error, receipt: j.receipt }));
  } else if (action === 'deliver' && args[0]) {
    const session = env('REVIEW_FELLOWSHIP_SESSION');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(session)) throw new Fault('INVALID_FELLOWSHIP_SESSION');
    await deliverReview(args[0], env('REVIEW_DELIVERY_OWNER'), client, new RepoCTracker(env('REVIEW_YOUTRACK_HELPER')), current,
      async (ticket, id, sha) => {
        await exec('fellowship', ['send', session, 'Eldric', `Google second-opinion review ${id} is recorded on https://youtrack.thegig.agency/issue/${ticket} for candidate ${sha}. Read the ticket, verify each finding and record acceptance/rejection with evidence for this exact SHA. This message grants no release authority.`], { timeout: 15000, maxBuffer: 10000 });
      });
    console.log(JSON.stringify({ id: args[0], delivery: 'dispatched' }));
  } else if (action === 'watch') {
    // Optional coordinator-side bridge, deliberately not started by the Google service.
    // Only a bounded id is sent to a fresh deliver process; all durable state stays in the service.
    for (;;) {
      try {
        const outbox = await client.call('/v1/outbox');
        for (const job of outbox.jobs as Job[]) {
          try {
            await exec(process.execPath, [process.argv[1]!, 'deliver', job.id], { timeout: 90000, maxBuffer: 10000 });
          } catch { console.error(JSON.stringify({ event: 'handoff_pending', jobId: job.id })); }
        }
      } catch { console.error(JSON.stringify({ event: 'outbox_unavailable' })); }
      await new Promise(resolve => setTimeout(resolve, 30000));
    }
  } else throw new Fault('USE_packet_submit_status_OR_deliver');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error(JSON.stringify({ error: e instanceof Fault ? e.code : 'CLIENT_OPERATION_FAILED' })); process.exitCode = 1;
  });
}
