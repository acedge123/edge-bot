import { Fault, type Job } from './contracts.js';
export interface ReviewApi {
  get(id: string): Promise<Job>;
  claim(id: string, owner: string): Promise<void>;
  begin(id: string, owner: string, step: 'comment' | 'notification'): Promise<boolean>;
  receipt(id: string, owner: string, commentId: string, notification: 'pending' | 'dispatched'): Promise<void>;
}
export interface Comment { id: string; text: string }
export interface Tracker {
  comments(ticket: string): Promise<Comment[]>;
  add(ticket: string, text: string): Promise<void>;
}
export interface Candidate { baseSha: string; headSha: string }
export type CandidateReader = (repository: string, pr: number, ref?: string, baseSha?: string) => Promise<Candidate>;
export type Notifier = (ticket: string, id: string, headSha: string) => Promise<void>;
const escaped = (s: string): string => s.replace(/@/g, '@\u200b').replace(/[<>]/g, '').replace(/`/g, "'");
export const markerFor = (job: Job) => `[google-review:${job.id}:${job.headSha}]`;
export function commentFor(job: Job): string {
  if (!job.result) throw new Fault('NO_RESULT');
  const r = job.result;
  const source = job.ref
    ? `Repository: ${job.repository} | Ref: ${job.ref}`
    : `PR: https://github.com/${job.repository}/pull/${job.pr}`;
  return [
    'Fellowship automation: Google second-opinion review — Eldric verification required.',
    markerFor(job),
    `Ticket: ${job.ticket} | ${source}`,
    `Candidate: ${job.headSha} | Base: ${job.baseSha}`,
    `Requested model: ${job.model} | Returned model: ${r.modelVersion} | Prompt: ${job.promptVersion}`,
    'Static analysis only. This is not an approval and no tests were executed by Google.',
    escaped(r.review.summary),
    ...r.review.findings.map((f, i) => `${i + 1}. ${f.severity.toUpperCase()} — ${escaped(f.title)}\n   ${escaped(f.path)}:${f.line}; confidence ${f.confidence}\n   Scenario: ${escaped(f.scenario)}\n   Evidence: ${escaped(f.evidence)}\n   Confirm with: ${escaped(f.confirmingTest)}`),
    r.review.findings.length ? '' : 'No actionable findings returned; Eldric must still verify acceptance and CI.',
    `Limitations: ${r.review.limitations.map(escaped).join('; ') || 'None stated by model; static analysis limitations still apply.'}`,
    'Eldric: record accepted/rejected findings, confirming test evidence and the exact candidate SHA on this ticket. Keep release authority unchanged.',
  ].filter(Boolean).join('\n\n');
}
export async function deliverReview(id: string, owner: string, api: ReviewApi, tracker: Tracker, candidate: CandidateReader, notify: Notifier): Promise<void> {
  await api.claim(id, owner);
  let job = await api.get(id);
  const current = await candidate(job.repository, job.pr, job.ref, job.baseSha);
  if (job.state !== 'completed' || current.headSha !== job.headSha || current.baseSha !== job.baseSha) throw new Fault('REVIEW_NOT_CURRENT', 409);
  if (job.receipt?.notification === 'dispatched') return;
  const marker = markerFor(job);
  let matches = (await tracker.comments(job.ticket)).filter(c => c.text.includes(marker));
  if (matches.length > 1) throw new Fault('DUPLICATE_REVIEW_COMMENTS', 409);
  if (!matches.length) {
    if (!await api.begin(id, owner, 'comment')) throw new Fault('COMMENT_OUTCOME_REQUIRES_RECONCILIATION', 409);
    // Any uncertain POST stops here. A later delivery first searches for the persisted marker.
    await tracker.add(job.ticket, commentFor(job));
    matches = (await tracker.comments(job.ticket)).filter(c => c.text.includes(marker));
  }
  const comment = matches[0];
  if (matches.length !== 1 || !comment) throw new Fault('COMMENT_READBACK_FAILED', 502);
  await api.receipt(id, owner, comment.id, 'pending');
  job = await api.get(id);
  const latest = await candidate(job.repository, job.pr, job.ref, job.baseSha);
  if (job.state !== 'completed' || latest.headSha !== job.headSha || latest.baseSha !== job.baseSha) throw new Fault('REVIEW_NOT_CURRENT', 409);
  if (!await api.begin(id, owner, 'notification')) throw new Fault('NOTIFICATION_OUTCOME_REQUIRES_RECONCILIATION', 409);
  await notify(job.ticket, job.id, job.headSha);
  await api.receipt(id, owner, comment.id, 'dispatched');
}
