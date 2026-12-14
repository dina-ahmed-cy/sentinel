import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { after, afterEach, before, describe, it } from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import pino from 'pino';
import { HttpQueuePublisher } from '../src/adapters/local/http-queue-publisher';
import { HealthController } from '../src/shared/health/health.controller';
import { PinoNestLogger } from '../src/shared/logging/logger';
import { EventLoopMonitor } from '../src/shared/runtime/event-loop-monitor';
import { readBuildInfo, readInstanceId } from '../src/shared/runtime/runtime-info';
import { testConfig, tx } from './helpers';

const runtime = { commit: 'abc', builtAt: 'now', instanceId: 'local', region: 'local', node: process.version };

describe('runtime information', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('reads the commit written at build time', () => {
    // Tests run from dist/test, so the build info is two folders up.
    const expected = JSON.parse(readFileSync(join(__dirname, '..', 'build-info.json'), 'utf8'));
    assert.deepEqual(readBuildInfo(), { commit: expected.commit, builtAt: expected.builtAt });
  });

  it('reports "local" off AWS without calling the metadata service', async () => {
    globalThis.fetch = async () => assert.fail('fetch must not be called');
    assert.equal(await readInstanceId(false), 'local');
  });

  it('reads the instance id with an IMDSv2 session token', async () => {
    const calls: Array<{ url: string; method?: string; token?: string }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), method: init.method, token: headers['X-aws-ec2-metadata-token'] });
      return new Response(String(url).endsWith('/api/token') ? 'session-token' : 'i-0123456789abcdef0');
    }) as typeof fetch;
    assert.equal(await readInstanceId(true), 'i-0123456789abcdef0');
    assert.equal(calls[0].method, 'PUT');
    assert.equal(calls[1].token, 'session-token');
  });

  it('reports "unavailable" when the metadata service fails or refuses', async () => {
    globalThis.fetch = (async () => {
      throw new Error('no route');
    }) as typeof fetch;
    assert.equal(await readInstanceId(true), 'unavailable');
    globalThis.fetch = (async (url: string) => new Response('x', { status: String(url).endsWith('/api/token') ? 200 : 401 })) as typeof fetch;
    assert.equal(await readInstanceId(true), 'unavailable');
  });
});

describe('health readiness', () => {
  it('answers 200 when every dependency is up', async () => {
    const health = new HealthController(testConfig('scorer'), runtime, { check: async () => ({ sqs: 'up', dynamodb: 'up' }) });
    assert.equal((await health.ready()).status, 'ready');
  });

  it('answers 503 and names the dependency that is down', async () => {
    const health = new HealthController(testConfig('scorer'), runtime, { check: async () => ({ sqs: 'up', dynamodb: 'down' }) });
    await assert.rejects(health.ready(), (error: unknown) => {
      assert.ok(error instanceof ServiceUnavailableException);
      assert.deepEqual((error.getResponse() as { checks: unknown }).checks, { sqs: 'up', dynamodb: 'down' });
      return true;
    });
  });

  it('liveness reports scorer modes only for the scorer', () => {
    assert.equal(new HealthController(testConfig('api'), runtime, { check: async () => ({}) }).liveness().scoringMode, undefined);
    assert.equal(new HealthController(testConfig('scorer'), runtime, { check: async () => ({}) }).liveness().scoringMode, 'pool');
  });
});

describe('NestJS logger adapter', () => {
  it('writes every Nest log level as a JSON line with the right pino level', () => {
    const lines: Array<{ level: number; msg: string; context?: string }> = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(JSON.parse(String(chunk)));
        cb();
      },
    });
    const logger = new PinoNestLogger(pino({ level: 'trace' }, sink));
    logger.log('a', 'Ctx');
    logger.error('b', 'trace', 'Ctx');
    logger.warn('c');
    logger.debug('d');
    logger.verbose('e');
    assert.deepEqual(lines.map((l) => [l.level, l.msg]), [[30, 'a'], [50, 'b'], [40, 'c'], [20, 'd'], [10, 'e']]);
    assert.equal(lines[0].context, 'Ctx');
  });
});

describe('event loop monitor', () => {
  it('reports delay percentiles and utilization, and resets them', async () => {
    const monitor = new EventLoopMonitor(10);
    await new Promise((r) => setTimeout(r, 50));
    const stats = monitor.stats();
    assert.ok(stats.delayMs.p99 >= 0);
    assert.ok(stats.utilization >= 0 && stats.utilization <= 1);
    monitor.reset();
    assert.ok(monitor.stats().sinceResetMs < 50);
    monitor.stop();
  });
});

describe('local queue publisher', () => {
  let server: Server;
  let url = '';
  let status = 202;
  before(async () => {
    server = createServer((req, res) => {
      req.resume();
      res.statusCode = req.headers['x-api-key'] === 'k' ? status : 401;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  const event = { type: 'TransactionSubmitted' as const, version: 1 as const, correlationId: 'c', source: 'live' as const, submittedAt: '2026-12-14T10:00:00Z', transaction: tx() };

  it('posts the event with the API key', async () => {
    status = 202;
    await new HttpQueuePublisher(url, 'k').publish(event);
  });

  it('fails when the scorer refuses the event', async () => {
    status = 400;
    await assert.rejects(new HttpQueuePublisher(url, 'k').publish(event), /HTTP 400/);
  });
});
