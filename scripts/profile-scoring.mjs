// Locates bottleneck 1 with a CPU profile of the scorer's main thread under
// load, once in inline mode and once in pool mode. The profile is taken with
// the built-in inspector (src/shared/runtime/cpu-profiler.ts) and summarised
// as self time per function. Raw .cpuprofile files open in Chrome DevTools.
import autocannon from 'autocannon';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_KEY, freePort, sampleTransactions, startRun, startService, stopService, writeJson } from './lib/bench-utils.mjs';

const PROFILE_SECONDS = 8;
const LOAD_SECONDS = 6;
const { dir, runId } = startRun('profile', { PROFILE_SECONDS, LOAD_SECONDS, connections: 16 });
console.log(`run ${runId}`);
const bodies = sampleTransactions(64).map((t) => JSON.stringify(t));

function summarize(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfUs = new Map();
  profile.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
  const byFunction = new Map();
  let total = 0;
  for (const [id, us] of selfUs) {
    const { functionName, url, lineNumber } = byId.get(id).callFrame;
    const file = url ? url.split(/[\\/]/).slice(-2).join('/') : '';
    const key = `${functionName || '(anonymous)'} ${file}${file ? `:${lineNumber + 1}` : ''}`.trim();
    byFunction.set(key, (byFunction.get(key) ?? 0) + us);
    total += us;
  }
  const top = [...byFunction.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([fn, us]) => ({ function: fn, selfMs: Math.round(us / 1000), percent: Math.round((us / total) * 1000) / 10 }));
  return { totalSampledMs: Math.round(total / 1000), top };
}

for (const mode of ['inline', 'pool']) {
  const port = await freePort();
  const out = join(dir, `scorer-${mode}.cpuprofile`);
  const env = { SCORING_MODE: mode, SCORER_PORT: String(port), CPU_PROFILE_SECONDS: String(PROFILE_SECONDS), CPU_PROFILE_OUT: out };
  if (mode === 'pool') env.POOL_SIZE = '1';
  const { child, url } = await startService('dist/src/scorer/main.js', env);
  try {
    let i = 0;
    await autocannon({
      url,
      connections: 16,
      duration: LOAD_SECONDS,
      requests: [{ method: 'POST', path: '/score', headers: { 'content-type': 'application/json', 'x-api-key': API_KEY }, setupRequest: (r) => ({ ...r, body: bodies[i++ % bodies.length] }) }],
    });
    for (let t = 0; t < 100 && !existsSync(out); t++) await new Promise((r) => setTimeout(r, 200));
    if (!existsSync(out)) throw new Error(`profile not written: ${out}`);
    await new Promise((r) => setTimeout(r, 500)); // let the write finish
    const summary = { mode, poolSize: mode === 'pool' ? 1 : 0, profileFile: `scorer-${mode}.cpuprofile`, ...summarize(JSON.parse(readFileSync(out, 'utf8'))) };
    writeJson(dir, `profile-summary-${mode}.json`, summary);
    console.log(`${mode}: top self time on the main thread`);
    for (const row of summary.top.slice(0, 5)) console.log(`  ${row.percent}%  ${row.function}`);
  } finally {
    await stopService(child);
  }
}
console.log(`raw results in results/raw/${runId}`);
