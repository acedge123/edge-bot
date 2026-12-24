import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from './config.js';
import { Fault } from './contracts.js';
import { Store } from './store.js';
import { GoogleReviewer } from './google.js';
import { Worker } from './worker.js';
import { serverFor } from './server.js';

async function main(): Promise<void> {
  process.umask(0o077);
  const config = loadConfig();
  mkdirSync(dirname(config.database), { recursive: true, mode: 0o700 });
  let credentials: Record<string, unknown> | undefined;
  if (process.env.GOOGLE_CREDENTIALS_JSON) {
    try {
      credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON) as Record<string, unknown>;
      if (credentials.type !== 'service_account' || credentials.project_id !== config.project || typeof credentials.private_key !== 'string') throw new Error();
    } catch { throw new Fault('CONFIG_GOOGLE_CREDENTIALS_JSON'); }
  }
  if (config.apiKey && (credentials || process.env.GOOGLE_APPLICATION_CREDENTIALS)) throw new Fault('CONFIG_AMBIGUOUS_GOOGLE_AUTH');
  const store = new Store(config.database);
  const acquireDeadline = Date.now() + 305000;
  for (;;) {
    try { store.acquire(); break; }
    catch (e) {
      if (!(e instanceof Fault) || e.code !== 'WORKER_ALREADY_ACTIVE' || Date.now() > acquireDeadline) throw e;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  const log = (event: string, fields: Record<string, string | number> = {}) => console.log(JSON.stringify({ event, ...fields }));
  const worker = new Worker(store, new GoogleReviewer(config, fetch, credentials), config, log);
  const server = serverFor(store, worker, config);
  const loop = setInterval(() => void worker.tick(), 1000);
  const heartbeat = setInterval(() => {
    try { store.renew(); } catch { worker.stop(); process.exitCode = 1; server.close(); clearInterval(loop); clearInterval(heartbeat); }
  }, 10000);
  server.listen(config.port, '0.0.0.0', () => {
    const address = server.address();
    log('review_service_ready', { enabled: String(config.enabled), port: address && typeof address !== 'string' ? address.port : config.port });
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return; stopping = true;
    clearInterval(loop); clearInterval(heartbeat); worker.stop(); server.close();
    // Let the bounded in-flight attempt settle before releasing ownership.
    setTimeout(() => { store.close(); process.exit(); }, 1500);
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch(e => {
  console.error(JSON.stringify({ event: 'startup_failed', code: e instanceof Fault ? e.code : 'STARTUP_FAILED' }));
  process.exitCode = 1;
});
