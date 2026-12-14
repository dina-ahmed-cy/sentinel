// Shared helpers for the benchmark scripts. Everything they measure is
// written as raw JSON under results/raw/<runId>/, together with meta.json.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const API_KEY = 'bench-key';

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** Creates results/raw/<runId>/ and writes meta.json describing the machine and the code measured. */
export function startRun(kind, settings) {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}`;
  const dir = join(ROOT, 'results', 'raw', runId);
  mkdirSync(dir, { recursive: true });
  const cpus = os.cpus();
  const meta = {
    kind,
    runId,
    startedAt: new Date().toISOString(),
    measuredCommit: git(['rev-parse', 'HEAD']) || 'unknown',
    dirtyTree: git(['status', '--porcelain', '--', 'src']) !== '',
    machine: {
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpuModel: cpus[0]?.model ?? 'unknown',
      logicalCores: os.availableParallelism(),
      totalMemoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
      node: process.version,
    },
    note: 'Local machine, local adapters (no AWS calls). Numbers describe this machine only.',
    settings,
  };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  return { runId, dir, meta };
}

export function writeJson(dir, name, data) {
  writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + '\n');
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Starts a service from dist/ as a separate process and waits until /health answers. */
export async function startService(entry, env) {
  const port = env.SCORER_PORT ?? env.API_PORT;
  const child = spawn(process.execPath, [join(ROOT, entry)], {
    cwd: ROOT,
    env: { ...process.env, ADAPTERS: 'local', API_KEY, LOG_LEVEL: 'warn', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', (d) => (stderr += d));
  child.stderr.on('data', (d) => (stderr += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`${entry} exited early: ${stderr}`);
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return { child, url };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`${entry} did not become healthy: ${stderr}`);
}

export async function stopService(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  child.kill();
  await exited;
}

export const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/** Seeded transactions for load tests (no real card data). */
export function sampleTransactions(count, seed = 7) {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from({ length: count }, (_, i) => ({
    transactionId: `bench-${i}`,
    cardRef: `card-${Math.floor(rand() * 1000)}`,
    amount: Math.round((5 + rand() * 8000) * 100) / 100,
    currency: 'EGP',
    merchantCategory: rand() < 0.1 ? '7995' : '5411',
    country: rand() < 0.2 ? 'AE' : 'EG',
    homeCountry: 'EG',
    channel: rand() < 0.4 ? 'online' : 'card_present',
    occurredAt: '2026-12-14T10:00:00Z',
  }));
}
