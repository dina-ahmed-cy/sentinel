// Local end-to-end smoke test with two real processes and local adapters.
// Starts the scorer and the api from dist/, sends a low-risk and a high-risk
// transaction through the api, waits for both decisions, runs a small
// streamed import, and checks that a request without the API key is refused.
// Exits 1 on any failure. Requires `npm run build` first.
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { API_KEY, freePort, ROOT, startService, stopService } from './lib/bench-utils.mjs';

const headers = { 'content-type': 'application/json', 'x-api-key': API_KEY };
const check = (cond, message) => {
  if (!cond) throw new Error(`smoke check failed: ${message}`);
  console.log(`ok  ${message}`);
};

const dataDir = join(ROOT, 'data', 'smoke');
mkdirSync(dataDir, { recursive: true });
spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-csv.mjs'), '--rows', '2000', '--seed', '42', '--out', join(dataDir, 'imports', 'sample.csv')], { stdio: 'ignore' });

const scorerPort = await freePort();
const apiPort = await freePort();
const scorer = await startService('dist/src/scorer/main.js', { SCORER_PORT: String(scorerPort), LOCAL_DATA_DIR: dataDir, POOL_SIZE: '2' });
const api = await startService('dist/src/api/main.js', { API_PORT: String(apiPort), SCORER_URL: scorer.url });

try {
  const base = { cardRef: 'card-smoke', currency: 'EGP', homeCountry: 'EG', occurredAt: '2026-12-14T02:10:00Z' };
  const low = { ...base, transactionId: 'smoke-low', amount: 85, merchantCategory: '5411', country: 'EG', channel: 'card_present', occurredAt: '2026-12-14T12:00:00Z' };
  const high = { ...base, transactionId: 'smoke-high', amount: 7200, merchantCategory: '7995', country: 'AE', channel: 'online' };

  for (const t of [low, high]) {
    const res = await fetch(`${api.url}/transactions`, { method: 'POST', headers, body: JSON.stringify(t) });
    check(res.status === 202, `api accepts ${t.transactionId} with 202`);
  }

  const decisions = {};
  for (const id of ['smoke-low', 'smoke-high']) {
    for (let i = 0; i < 100 && !decisions[id]; i++) {
      const res = await fetch(`${scorer.url}/decisions/${id}`, { headers });
      if (res.ok) decisions[id] = await res.json();
      else await new Promise((r) => setTimeout(r, 50));
    }
  }
  check(decisions['smoke-low']?.verdict === 'approve', 'low-risk transaction approved by the scorer');
  check(decisions['smoke-high']?.verdict === 'block', 'high-risk transaction blocked by the scorer');

  const imp = await fetch(`${scorer.url}/imports`, { method: 'POST', headers, body: JSON.stringify({ objectKey: 'imports/sample.csv' }) });
  const report = await imp.json();
  check(imp.status === 201 && report.rows === 2000 && report.mode === 'stream', 'streamed import of 2,000 rows');

  const unauth = await fetch(`${api.url}/transactions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(low) });
  check(unauth.status === 401, 'request without x-api-key refused with 401');

  for (const svc of [api, scorer]) {
    const ready = await fetch(`${svc.url}/health/ready`);
    check(ready.status === 200, `${svc.url.endsWith(String(apiPort)) ? 'api' : 'scorer'} readiness 200`);
  }
  console.log('local smoke test passed');
} finally {
  await stopService(api.child);
  await stopService(scorer.child);
}
