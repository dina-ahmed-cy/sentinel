import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { ApiModule } from '../src/api/api.module';
import { ScorerModule } from '../src/scorer/scorer.module';
import { requestLogging } from '../src/shared/http/request-logging.middleware';
import { riskyTx, silentLogger, testConfig, tx } from './helpers';

/** Both services in one test process, each with its own Nest app and port, local adapters. */
describe('local end to end: api -> queue -> scorer', () => {
  let scorer: INestApplication;
  let api: INestApplication;
  let scorerUrl = '';
  let apiUrl = '';
  const dataDir = mkdtempSync(join(tmpdir(), 'sentinel-e2e-'));
  const runtime = { commit: 'test', builtAt: 'test', instanceId: 'local', region: 'local', node: process.version };
  const headers = { 'content-type': 'application/json', 'x-api-key': 'test-key' };
  // Response bodies are untyped JSON in these tests.
  const json = async (res: Response): Promise<any> => res.json();

  before(async () => {
    const header = 'transactionId,cardRef,amount,currency,merchantCategory,country,homeCountry,channel,occurredAt';
    const rows = Array.from({ length: 100 }, (_, i) => `imp-${i},card-${i},${i % 4 === 0 ? 6000 : 50},EGP,5411,EG,EG,card_present,2026-12-14T10:00:00Z`);
    writeFileSync(join(dataDir, 'small.csv'), [header, ...rows].join('\n') + '\n');
    scorer = await NestFactory.create(ScorerModule.register({ config: testConfig('scorer', { MODEL_PASSES: '20', LOCAL_DATA_DIR: dataDir }), runtime, logger: silentLogger }), { logger: false });
    scorer.use(requestLogging(silentLogger));
    await scorer.listen(0, '127.0.0.1');
    scorerUrl = `http://127.0.0.1:${(scorer.getHttpServer().address() as AddressInfo).port}`;

    api = await NestFactory.create(ApiModule.register({ config: testConfig('api', { SCORER_URL: scorerUrl }), runtime, logger: silentLogger }), { logger: false });
    api.use(requestLogging(silentLogger));
    await api.listen(0, '127.0.0.1');
    apiUrl = `http://127.0.0.1:${(api.getHttpServer().address() as AddressInfo).port}`;
  });

  after(async () => {
    await api.close();
    await scorer.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function waitForDecision(id: string): Promise<{ verdict: string; correlationId: string }> {
    for (let i = 0; i < 50; i++) {
      const res = await fetch(`${scorerUrl}/decisions/${id}`, { headers });
      if (res.status === 200) return json(res);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no decision for ${id}`);
  }

  it('accepts a transaction with 202 and the scorer stores a decision', async () => {
    const res = await fetch(`${apiUrl}/transactions`, { method: 'POST', headers: { ...headers, 'x-correlation-id': 'corr-e2e' }, body: JSON.stringify(riskyTx({ transactionId: 'e2e-1' })) });
    assert.equal(res.status, 202);
    const body = await json(res);
    assert.equal(body.status, 'queued');
    assert.equal(body.correlationId, 'corr-e2e');
    const decision = await waitForDecision('e2e-1');
    assert.equal(decision.verdict, 'block');
    assert.equal(decision.correlationId, 'corr-e2e', 'correlation id travels through the queue');
  });

  it('rejects requests without the API key', async () => {
    const res = await fetch(`${apiUrl}/transactions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx()) });
    assert.equal(res.status, 401);
  });

  it('rejects an invalid body with 400 and lists the errors', async () => {
    const res = await fetch(`${apiUrl}/transactions`, { method: 'POST', headers, body: JSON.stringify({ ...tx(), amount: 'ten' }) });
    assert.equal(res.status, 400);
    const body = await json(res);
    assert.deepEqual(body.errors, ['amount must be a number greater than 0 and at most 1000000']);
  });

  it('exposes liveness and readiness without the API key', async () => {
    const live = await json(await fetch(`${apiUrl}/health`));
    assert.equal(live.status, 'ok');
    assert.equal(live.service, 'api');
    assert.equal(live.commit, 'test');
    const ready = await fetch(`${scorerUrl}/health/ready`);
    assert.equal(ready.status, 200);
  });

  it('scores synchronously on POST /score without storing', async () => {
    const res = await fetch(`${scorerUrl}/score`, { method: 'POST', headers, body: JSON.stringify(tx({ transactionId: 'sync-1' })) });
    assert.equal(res.status, 200);
    assert.equal((await json(res)).verdict, 'approve');
    assert.equal((await fetch(`${scorerUrl}/decisions/sync-1`, { headers })).status, 404);
  });

  it('reports event-loop and pool metrics', async () => {
    const metrics = await json(await fetch(`${scorerUrl}/metrics`, { headers }));
    assert.equal(metrics.pool.mode, 'pool');
    assert.equal(typeof metrics.eventLoop.delayMs.p99, 'number');
    assert.ok(metrics.decisions.processed >= 1);
  });

  it('runs an import over HTTP and reads the report back', async () => {
    const res = await fetch(`${scorerUrl}/imports`, { method: 'POST', headers, body: JSON.stringify({ objectKey: 'small.csv' }) });
    assert.equal(res.status, 201);
    const report = await json(res);
    assert.equal(report.mode, 'stream', 'the default import mode is stream');
    assert.equal(report.rows, 100);
    assert.equal(report.verdicts.approve + report.verdicts.review + report.verdicts.block, 100);
    const read = await fetch(`${scorerUrl}/imports/${report.importId}`, { headers });
    assert.equal(read.status, 200);
    assert.deepEqual(await json(read), report);
  });

  it('rejects unsafe object keys and unknown modes, and returns 404 for unknown ids', async () => {
    const post = (body: unknown) => fetch(`${scorerUrl}/imports`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await post({ objectKey: '../secret.csv' })).status, 400);
    assert.equal((await post({ objectKey: 'small.csv', mode: 'fast' })).status, 400);
    assert.equal((await post({})).status, 400);
    assert.equal((await fetch(`${scorerUrl}/imports/unknown`, { headers })).status, 404);
    assert.equal((await fetch(`${scorerUrl}/decisions/unknown`, { headers })).status, 404);
  });

  it('refuses an invalid event on the local queue route', async () => {
    const res = await fetch(`${scorerUrl}/internal/queue/messages`, { method: 'POST', headers, body: JSON.stringify({ type: 'TransactionSubmitted', version: 1 }) });
    assert.equal(res.status, 400);
  });

  it('resets the event-loop metrics', async () => {
    const res = await fetch(`${scorerUrl}/metrics/reset`, { method: 'POST', headers });
    assert.equal(res.status, 204);
    const metrics = await json(await fetch(`${scorerUrl}/metrics`, { headers }));
    assert.ok(metrics.eventLoop.sinceResetMs < 5000);
  });
});
