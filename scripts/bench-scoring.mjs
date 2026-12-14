// Bottleneck 1 benchmark: CPU-heavy scoring on the main thread vs a worker pool.
//
// For each configuration a fresh scorer process is started. While autocannon
// drives POST /score with 16 connections, a second autocannon client calls
// GET /health at a fixed 20 requests per second. A blocked event loop shows up
// as slow /health answers and as high event-loop delay, even though /health
// itself does almost no work.
//
// Configurations run in rotation (A B C, A B C, A B C) so that machine drift
// affects all of them alike. Raw results: results/raw/<runId>/scoring-*.json
import autocannon from 'autocannon';
import os from 'node:os';
import { API_KEY, freePort, sampleTransactions, startRun, startService, stopService, writeJson } from './lib/bench-utils.mjs';

const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const DURATION_SEC = Number(process.env.BENCH_DURATION_SEC ?? 10);
const CONNECTIONS = 16;
const HEALTH_RATE = 20;
const defaultPool = Math.max(1, os.availableParallelism() - 1);

const CONFIGS = [
  { name: 'inline', label: 'Before: inline on the main thread', env: { SCORING_MODE: 'inline' } },
  { name: 'pool-1', label: 'After: worker pool, 1 thread', env: { SCORING_MODE: 'pool', POOL_SIZE: '1' } },
  { name: `pool-${defaultPool}`, label: `After: worker pool, ${defaultPool} threads (default)`, env: { SCORING_MODE: 'pool', POOL_SIZE: String(defaultPool) } },
];

const bodies = sampleTransactions(64).map((t) => JSON.stringify(t));
const headers = { 'content-type': 'application/json', 'x-api-key': API_KEY };

const { dir, runId } = startRun('scoring', { ROUNDS, DURATION_SEC, CONNECTIONS, HEALTH_RATE, modelPasses: 1000, configs: CONFIGS });
console.log(`run ${runId}`);

function scoreLoad(url, duration, connections) {
  let i = 0;
  return autocannon({
    url,
    connections,
    duration,
    requests: [{ method: 'POST', path: '/score', headers, setupRequest: (req) => ({ ...req, body: bodies[i++ % bodies.length] }) }],
  });
}

const summarize = (r) => ({
  requestsPerSec: r.requests.average,
  latencyMs: { p50: r.latency.p50, p90: r.latency.p90, p99: r.latency.p99, max: r.latency.max },
  total2xx: r['2xx'],
  non2xx: r.non2xx,
  errors: r.errors,
  timeouts: r.timeouts,
});

async function getMetrics(url) {
  return (await fetch(`${url}/metrics`, { headers })).json();
}

for (let round = 1; round <= ROUNDS; round++) {
  for (const config of CONFIGS) {
    const port = await freePort();
    const { child, url } = await startService('dist/src/scorer/main.js', { ...config.env, SCORER_PORT: String(port) });
    try {
      await scoreLoad(url, 3, 4); // warm-up: JIT, worker threads

      // Idle baseline of the event-loop delay histogram (timer granularity differs by OS).
      await fetch(`${url}/metrics/reset`, { method: 'POST', headers });
      await new Promise((r) => setTimeout(r, 2000));
      const idle = await getMetrics(url);

      await fetch(`${url}/metrics/reset`, { method: 'POST', headers });
      const [score, health] = await Promise.all([
        scoreLoad(url, DURATION_SEC, CONNECTIONS),
        autocannon({ url: `${url}/health`, connections: 1, overallRate: HEALTH_RATE, duration: DURATION_SEC }),
      ]);
      const loaded = await getMetrics(url);

      const result = {
        config: config.name,
        label: config.label,
        round,
        score: summarize(score),
        health: summarize(health),
        eventLoopIdle: idle.eventLoop,
        eventLoopUnderLoad: loaded.eventLoop,
        pool: loaded.pool,
      };
      writeJson(dir, `scoring-${config.name}-r${round}.json`, result);
      console.log(
        `${config.name} r${round}: score ${result.score.requestsPerSec} req/s p99 ${result.score.latencyMs.p99} ms | health p99 ${result.health.latencyMs.p99} ms | loop delay p99 ${loaded.eventLoop.delayMs.p99} ms`,
      );
    } finally {
      await stopService(child);
    }
  }
}
console.log(`raw results in results/raw/${runId}`);
