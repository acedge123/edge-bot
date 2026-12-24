import { GoogleAuth } from 'google-auth-library';
import { Fault, parseReview, reviewSchema, SYSTEM_PROMPT, type Packet, type ProviderResult } from './contracts.js';
import type { Config } from './config.js';

export interface Reviewer { review(packet: Packet, signal: AbortSignal): Promise<ProviderResult> }
export function requestBody(packet: Packet, outputTokens: number): object {
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(packet) }] }],
    generationConfig: {
      maxOutputTokens: outputTokens, responseMimeType: 'application/json', responseSchema: reviewSchema,
      thinkingConfig: { thinkingLevel: 'MEDIUM' },
    },
    // No tools, function declarations, grounding, code execution, continuations or SDK retries.
  };
}
export function reservationUsd(packet: Packet, config: Config): number {
  // UTF-8 bytes conservatively upper-bound ordinary text tokens; reserve extra protocol overhead.
  const input = Buffer.byteLength(JSON.stringify(requestBody(packet, config.maxOutputTokens))) + 4096;
  return (input * config.inputUsdPerMillion + config.maxOutputTokens * config.outputUsdPerMillion) / 1e6;
}
export async function boundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new Fault('EMPTY_RESPONSE', 502);
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new Fault('RESPONSE_TOO_LARGE', 502);
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally { await reader.cancel().catch(() => undefined); }
}
export class GoogleReviewer implements Reviewer {
  private readonly auth: GoogleAuth;
  constructor(private readonly config: Config, private readonly fetcher: typeof fetch = fetch, credentials?: Record<string, unknown>, private readonly tokenProvider?: () => Promise<string | null>) {
    this.auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'], ...(credentials ? { credentials } : {}) });
  }
  async review(packet: Packet, signal: AbortSignal): Promise<ProviderResult> {
    const c = this.config;
    const host = c.location === 'global' ? 'aiplatform.googleapis.com' : `${c.location}-aiplatform.googleapis.com`;
    const url = `https://${host}/v1/projects/${c.project}/locations/${c.location}/publishers/google/models/${c.model}:generateContent`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    try {
      if (c.apiKey) headers['x-goog-api-key'] = c.apiKey;
      else {
        const token = await (this.tokenProvider ? this.tokenProvider() : this.auth.getAccessToken());
        if (!token) throw new Error();
        headers.authorization = `Bearer ${token}`;
      }
    } catch { throw new Fault('GOOGLE_AUTH_FAILED', 502); }
    signal.throwIfAborted();
    // Fetch has no automatic retry. Do not use auth.request() (which may retry POSTs).
    const response = await this.fetcher(url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(requestBody(packet, c.maxOutputTokens)), signal });
    if (!response.ok) {
      await response.body?.cancel();
      // Never echo provider bodies, URLs, headers or credential exceptions.
      throw new Fault(`GOOGLE_HTTP_${response.status}`, 502);
    }
    const raw = await boundedJson(response, 256000) as {
      candidates?: { finishReason?: string; continuationToken?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
      modelVersion?: string; responseId?: string;
    };
    const candidate = raw.candidates?.[0];
    if (raw.candidates?.length !== 1 || !candidate || candidate.finishReason !== 'STOP' || candidate.continuationToken) throw new Fault('GOOGLE_INCOMPLETE_RESPONSE', 502);
    const output = candidate.content?.parts?.filter(p => !p.thought).map(p => p.text ?? '').join('') ?? '';
    if (!raw.modelVersion || !/^[A-Za-z0-9._-]{1,200}$/.test(raw.modelVersion)) throw new Fault('GOOGLE_MISSING_MODEL_VERSION', 502);
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { throw new Fault('GOOGLE_INVALID_JSON', 502); }
    const count = (n: unknown): number => Number.isSafeInteger(n) && (n as number) >= 0 ? n as number : 0;
    return {
      review: parseReview(parsed, packet), modelVersion: raw.modelVersion,
      responseId: raw.responseId && /^[A-Za-z0-9._:-]{1,200}$/.test(raw.responseId) ? raw.responseId : null,
      usage: { input: count(raw.usageMetadata?.promptTokenCount), output: count(raw.usageMetadata?.candidatesTokenCount), thinking: count(raw.usageMetadata?.thoughtsTokenCount) },
    };
  }
}
