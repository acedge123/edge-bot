import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { Fault, validReviewRef, type Packet } from './contracts.js';

const exec = promisify(execFile);
export const harnessRepository = 'fellowship-local/harness';
const sha = /^[a-f0-9]{40}$/;

async function git(dir: string, ...args: string[]): Promise<string> {
  const result = await exec('git', ['-C', dir, ...args], { timeout: 20000, maxBuffer: 2_000_000 });
  return result.stdout;
}

export async function revisionHead(
  repository: string, ref: string, github: (path: string) => Promise<unknown>, harnessDir?: string,
): Promise<string> {
  if (!validReviewRef(ref)) throw new Fault('INVALID_REF');
  let head: string;
  if (repository === harnessRepository) {
    if (!ref.startsWith('refs/fellowship-review/') || !harnessDir || !isAbsolute(harnessDir)) throw new Fault('HARNESS_REF_NOT_CONFIGURED');
    head = (await git(harnessDir, 'rev-parse', '--verify', ref + '^{commit}')).trim();
  } else {
    if (!ref.startsWith('refs/heads/') || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository)) throw new Fault('INVALID_REMOTE_REF');
    const apiRef = ref.slice(5).split('/').map(encodeURIComponent).join('/');
    const result = await github(`repos/${repository}/git/ref/${apiRef}`) as { ref?: string; object?: { sha?: string; type?: string } };
    if (result.ref !== ref || result.object?.type !== 'commit') throw new Fault('REF_NOT_FOUND');
    head = result.object.sha ?? '';
  }
  if (!sha.test(head)) throw new Fault('INVALID_REF_HEAD');
  return head;
}

export async function buildRevisionPacket(
  repository: string, ref: string, base: string, head: string, ticket: string,
  worktree: string, criteriaPath: string, evidencePath: string, candidateAt = Date.now(),
): Promise<Packet> {
  if (!sha.test(base) || !sha.test(head) || base === head || !validReviewRef(ref) || !isAbsolute(worktree)) throw new Fault('INVALID_REVISION_RANGE');
  await git(worktree, 'merge-base', '--is-ancestor', base, head);
  const range = ['--no-ext-diff', '--no-textconv', '--no-renames', base, head];
  const paths = (await git(worktree, 'diff', '--name-only', '-z', ...range)).split('\0').filter(Boolean);
  if (!paths.length || paths.length > 100) throw new Fault('UNSUPPORTED_DIFF_SIZE');
  const files: Packet['files'] = [];
  for (const path of paths) {
    // Literal paths prevent git pathspec expansion and make each patch independent.
    if (/(?:^|\/)(?:\.env(?:\.|$)|secrets?(?:\.|\/)|credentials(?:\.|\/)|.*\.(?:p12|pem|key)$)/i.test(path)) throw new Fault('SENSITIVE_DIFF_PATH');
    const patch = await git(worktree, 'diff', ...range, '--', ':(literal)' + path);
    if (!/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(patch)) throw new Fault('UNSUPPORTED_FILE_DIFF');
    files.push({ path, patch });
  }
  return {
    repository, pr: 0, ref, ticket, baseSha: base, headSha: head, candidateAt,
    acceptanceCriteria: await readFile(criteriaPath, 'utf8'), files,
    context: 'Review the exact versioned diff. The coordinator supplied acceptance criteria and verification evidence.',
    ciEvidence: await readFile(evidencePath, 'utf8'),
  };
}
