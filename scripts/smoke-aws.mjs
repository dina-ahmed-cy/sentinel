// Smoke test against the deployed stack, run from your own machine.
// It records what the running system reports about itself and writes it to
// evidence/aws/smoke-<timestamp>.json (API key and host names redacted).
//
//   PowerShell:
//     $env:API_URL="http://<ApiUrl output>"; $env:SCORER_URL="http://<ScorerUrl output>"; $env:API_KEY="<secret value>"
//     npm run smoke:aws
//
// The API key is read from the environment only and is never written to disk.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib/bench-utils.mjs';

const { API_URL, SCORER_URL, API_KEY } = process.env;
if (!API_URL || !SCORER_URL || !API_KEY) {
  console.error('Set API_URL, SCORER_URL and API_KEY (stack outputs and the secret value).');
  process.exit(1);
}
const headers = { 'content-type': 'application/json', 'x-api-key': API_KEY };
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const steps = [];
let failed = false;

async function step(name, fn) {
  const startedAt = new Date().toISOString();
  try {
    const detail = await fn();
    steps.push({ name, ok: true, startedAt, detail });
    console.log(`ok    ${name}`);
  } catch (error) {
    failed = true;
    steps.push({ name, ok: false, startedAt, error: String(error) });
    console.log(`FAIL  ${name}: ${error}`);
  }
}

async function json(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

await step('api /health reports the deployed commit and AWS adapters', async () => {
  const body = await json(await fetch(`${API_URL}/health`));
  if (body.adapters !== 'aws') throw new Error(`adapters=${body.adapters}`);
  return body;
});
await step('scorer /health reports the deployed commit and AWS adapters', async () => {
  const body = await json(await fetch(`${SCORER_URL}/health`));
  if (body.adapters !== 'aws') throw new Error(`adapters=${body.adapters}`);
  return body;
});
await step('api readiness: SQS reachable', async () => {
  const res = await fetch(`${API_URL}/health/ready`);
  const body = await json(res);
  if (res.status !== 200) throw new Error(JSON.stringify(body));
  return body;
});
await step('scorer readiness: SQS and DynamoDB reachable', async () => {
  const res = await fetch(`${SCORER_URL}/health/ready`);
  const body = await json(res);
  if (res.status !== 200) throw new Error(JSON.stringify(body));
  return body;
});

const ids = { low: `smoke-${stamp}-low`, high: `smoke-${stamp}-high` };
const base = { cardRef: 'card-smoke', currency: 'EGP', homeCountry: 'EG' };
const txs = {
  low: { ...base, transactionId: ids.low, amount: 85, merchantCategory: '5411', country: 'EG', channel: 'card_present', occurredAt: '2026-12-14T12:00:00Z' },
  high: { ...base, transactionId: ids.high, amount: 7200, merchantCategory: '7995', country: 'AE', channel: 'online', occurredAt: '2026-12-14T02:10:00Z' },
};

for (const kind of ['low', 'high']) {
  await step(`api accepts the ${kind}-risk transaction and publishes it to SQS (202)`, async () => {
    const res = await fetch(`${API_URL}/transactions`, { method: 'POST', headers, body: JSON.stringify(txs[kind]) });
    const body = await json(res);
    if (res.status !== 202) throw new Error(`${res.status} ${JSON.stringify(body)}`);
    return body;
  });
}

for (const [kind, expected] of [['low', 'approve'], ['high', 'block']]) {
  await step(`scorer consumed the ${kind}-risk event from SQS and stored "${expected}" in DynamoDB`, async () => {
    for (let i = 0; i < 60; i++) {
      const res = await fetch(`${SCORER_URL}/decisions/${ids[kind]}`, { headers });
      if (res.status === 200) {
        const decision = await res.json();
        if (decision.verdict !== expected) throw new Error(`verdict ${decision.verdict}`);
        return { ...decision, observedAfterPolls: i + 1 };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('no decision after 60 s');
  });
}

await step('scorer streams imports/sample-10k.csv from S3 and stores the report in DynamoDB', async () => {
  const res = await fetch(`${SCORER_URL}/imports`, { method: 'POST', headers, body: JSON.stringify({ objectKey: 'imports/sample-10k.csv' }) });
  const body = await json(res);
  if (res.status !== 201) throw new Error(`${res.status} ${JSON.stringify(body)}`);
  const stored = await json(await fetch(`${SCORER_URL}/imports/${body.importId}`, { headers }));
  if (stored.importId !== body.importId) throw new Error('report not readable');
  return body;
});

await step('request without x-api-key is refused (401)', async () => {
  const res = await fetch(`${API_URL}/transactions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(txs.low) });
  if (res.status !== 401) throw new Error(`status ${res.status}`);
  return { status: res.status };
});

const redact = (value) => JSON.parse(JSON.stringify(value).replaceAll(API_KEY, '<redacted-api-key>').replace(/ec2-[\d-]+\.[a-z0-9.-]*amazonaws\.com/g, '<redacted-host>').replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<redacted-ip>'));
const evidence = redact({
  kind: 'aws-smoke-test',
  ranAt: new Date().toISOString(),
  target: { apiUrl: API_URL, scorerUrl: SCORER_URL },
  passed: !failed,
  steps,
});
const dir = join(ROOT, 'evidence', 'aws');
mkdirSync(dir, { recursive: true });
const file = join(dir, `smoke-${stamp}.json`);
writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
console.log(`${failed ? 'SMOKE TEST FAILED' : 'smoke test passed'}; evidence written to evidence/aws/smoke-${stamp}.json`);
process.exit(failed ? 1 : 0);
