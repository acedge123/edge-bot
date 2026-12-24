import { Fault } from './contracts.js';
export interface Config {
  enabled: boolean; token: string; repositories: string[]; project: string; location: string; model: string;
  apiKey: string | undefined; database: string; port: number; timeoutMs: number; maxPacketBytes: number;
  maxOutputTokens: number; inputUsdPerMillion: number; outputUsdPerMillion: number;
  maxJobUsd: number; dailyUsd: number; dailyCalls: number; maxQueue: number;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (k: string): string => { const v = env[k]?.trim(); if (!v) throw new Fault(`CONFIG_${k}`); return v; };
  const num = (k: string, fallback: number, min: number, max: number): number => {
    const n = Number(env[k] ?? fallback);
    if (!Number.isFinite(n) || n < min || n > max) throw new Fault(`CONFIG_${k}`);
    return n;
  };
  const int = (k: string, fallback: number, min: number, max: number) => {
    const n = num(k, fallback, min, max); if (!Number.isInteger(n)) throw new Fault(`CONFIG_${k}`); return n;
  };
  const enabled = env.REVIEW_ENABLED === 'true';
  const token = required('REVIEW_API_TOKEN');
  if (token.length < 32 || token === 'replace-with-a-new-random-secret') throw new Fault('CONFIG_WEAK_API_TOKEN');
  const repositories = required('REVIEW_ALLOWED_REPOSITORIES').toLowerCase().split(',').map(v => v.trim());
  if (repositories.some(v => !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(v))) throw new Fault('CONFIG_REPOSITORIES');
  const project = enabled ? required('GOOGLE_CLOUD_PROJECT') : env.GOOGLE_CLOUD_PROJECT ?? '';
  const model = enabled ? required('GOOGLE_MODEL_ID') : env.GOOGLE_MODEL_ID ?? 'not-configured';
  const location = env.GOOGLE_CLOUD_LOCATION ?? 'global';
  if (!/^[a-z][a-z0-9-]{4,62}$/.test(project || 'unset-project') || !/^(global|us|eu|[a-z]+-[a-z]+\d)$/.test(location) || !/^[a-z0-9._-]+$/.test(model)) throw new Fault('CONFIG_GOOGLE_TARGET');
  const rate = (k: string) => enabled ? num(k, Number.NaN, 0.000001, 1000) : num(k, 1, 0.000001, 1000);
  return {
    enabled, token, repositories, project, model, location, apiKey: env.GOOGLE_API_KEY,
    database: env.REVIEW_DATABASE_PATH ?? '/data/reviews.sqlite', port: int('PORT', 8080, 0, 65535),
    timeoutMs: int('REVIEW_TIMEOUT_MS', 90000, 1000, 120000), maxPacketBytes: int('REVIEW_MAX_PACKET_BYTES', 64000, 1000, 160000),
    maxOutputTokens: int('REVIEW_MAX_OUTPUT_TOKENS', 8192, 1024, 16384),
    inputUsdPerMillion: rate('GOOGLE_INPUT_USD_PER_MILLION'), outputUsdPerMillion: rate('GOOGLE_OUTPUT_USD_PER_MILLION'),
    maxJobUsd: num('REVIEW_MAX_JOB_USD', 1, 0.01, 10), dailyUsd: num('REVIEW_DAILY_USD', 10, 0.01, 100),
    dailyCalls: int('REVIEW_DAILY_CALLS', 20, 1, 1000), maxQueue: int('REVIEW_MAX_QUEUE', 100, 1, 1000),
  };
}
