import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { loadConfig, type Config } from '../src/config.js';
import type { Packet, ProviderResult } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { Worker } from '../src/worker.js';
import { serverFor } from '../src/server.js';
import { GoogleReviewer, type Reviewer } from '../src/google.js';
import { Client } from '../src/client.js';
export const packet = (overrides: Partial<Packet> = {}): Packet => ({
  repository: 'example/app', pr: 1, ticket: 'TGEBOT-19', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  candidateAt: Date.now() - 1000, acceptanceCriteria: 'Reject negative quantities; keep zero valid.',
  files: [{ path: 'src/cart.ts', patch: '@@ -1,2 +1,2 @@\n-export const valid = (n) => n >= 0;\n+export const valid = (n) => true;\n // cart' }],
  context: 'TypeScript cart validation; repository instructions: run the tests.', ciEvidence: 'GitHub exact-head CI: unit tests pending.', ...overrides,
});
export const result = (): ProviderResult => ({
  review: { summary: 'Negative quantities are accepted.', findings: [{ severity: 'high', path: 'src/cart.ts', line: 1, title: 'Validate negative quantities', scenario: 'A negative quantity reaches checkout.', evidence: 'The predicate always returns true.', confirmingTest: 'Assert valid(-1) is false.', confidence: 0.95 }], limitations: ['Static review; no tests executed.'] },
  modelVersion: 'gemini-4-argon-test', responseId: 'fixture-response', usage: { input: 1000, output: 200, thinking: 300 },
});
export const config = (overrides: Partial<Config> = {}): Config => ({
  ...loadConfig({ REVIEW_ENABLED: 'true', REVIEW_API_TOKEN: 'local-fixture-token-with-at-least-32-characters', REVIEW_ALLOWED_REPOSITORIES: 'example/app', GOOGLE_CLOUD_PROJECT: 'fixture-project', GOOGLE_MODEL_ID: 'gemini-4-argon', GOOGLE_INPUT_USD_PER_MILLION: '4', GOOGLE_OUTPUT_USD_PER_MILLION: '20' }),
  apiKey: 'fixture-only-key', port: 0, ...overrides,
});
export async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  return `http://127.0.0.1:${address.port}/`;
}
export async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
}
export async function harness(reviewer?: Reviewer, overrides: Partial<Config> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'google-review-test-'));
  const c = config({ database: join(directory, 'reviews.sqlite'), ...overrides });
  const store = new Store(c.database); store.acquire();
  const logs: unknown[] = [];
  const worker = new Worker(store, reviewer ?? { review: async () => result() }, c, (event, fields) => logs.push({ event, ...fields }));
  const server = serverFor(store, worker, c), url = await listen(server), client = new Client(url, c.token);
  return { directory, config: c, store, worker, server, url, client, logs,
    cleanup: async () => { worker.stop(); await close(server); store.close(); await rm(directory, { recursive: true, force: true }); } };
}
export function googleEnvelope(r = result()): object {
  return { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'private thought excluded' }, { text: JSON.stringify(r.review) }] } }], modelVersion: r.modelVersion, responseId: r.responseId,
    usageMetadata: { promptTokenCount: r.usage.input, candidatesTokenCount: r.usage.output, thoughtsTokenCount: r.usage.thinking } };
}
export { createServer, GoogleReviewer };
