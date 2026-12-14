// Builds the benchmark tables from the raw JSON in results/raw/. Uses the most
// recent complete run of each kind (3+ rounds) and reports medians across rounds.
//
//   node scripts/render-results.mjs          print the tables, or, if docs/performance.md
//                                            exists, rewrite the tables between its markers
//   node scripts/render-results.mjs --check  fail if the tables in docs/performance.md
//                                            differ from the raw data (skipped without it)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { median, ROOT } from './lib/bench-utils.mjs';

const RAW = join(ROOT, 'results', 'raw');
const DOC = join(ROOT, 'docs', 'performance.md');
const check = process.argv.includes('--check');

function latestRun(kind, minRounds) {
  const runs = existsSync(RAW) ? readdirSync(RAW).filter((d) => d.endsWith(`-${kind}`)).sort() : [];
  for (const run of runs.reverse()) {
    const meta = JSON.parse(readFileSync(join(RAW, run, 'meta.json'), 'utf8'));
    if ((meta.settings.ROUNDS ?? 1) >= minRounds) return { run, meta, dir: join(RAW, run) };
  }
  throw new Error(`no complete ${kind} run with at least ${minRounds} rounds in results/raw`);
}

const readJson = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const files = (dir, prefix) => readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.json'));
const fmt = (n, digits = 1) => (Math.round(n * 10 ** digits) / 10 ** digits).toLocaleString('en-US');
const mib = (bytes) => fmt(bytes / 2 ** 20, 1);

function machineLine(meta) {
  const m = meta.machine;
  return `Run \`${meta.runId}\` on ${m.cpuModel}, ${m.logicalCores} logical cores, ${m.totalMemoryGiB} GiB, ${m.platform}, Node ${m.node}; measured commit \`${meta.measuredCommit.slice(0, 12)}\`${meta.dirtyTree ? ' (with uncommitted changes)' : ''}. Raw data: [results/raw/${meta.runId}/](../results/raw/${meta.runId}/).`;
}

function scoringTable() {
  const { meta, dir } = latestRun('scoring', 3);
  const rows = meta.settings.configs.map((config) => {
    const runs = files(dir, `scoring-${config.name}-`).map((f) => readJson(dir, f));
    const m = (pick) => median(runs.map(pick));
    return `| ${config.label} | ${fmt(m((r) => r.score.requestsPerSec), 0)} | ${fmt(m((r) => r.score.latencyMs.p99), 0)} | ${fmt(m((r) => r.health.latencyMs.p50), 0)} / ${fmt(m((r) => r.health.latencyMs.p99), 0)} | ${fmt(m((r) => r.eventLoopUnderLoad.delayMs.p99))} | ${fmt(m((r) => r.eventLoopIdle.delayMs.p99))} | ${fmt(m((r) => r.eventLoopUnderLoad.utilization), 2)} | ${runs.reduce((s, r) => s + r.score.non2xx + r.score.errors + r.health.non2xx + r.health.errors, 0)} |`;
  });
  return [
    machineLine(meta),
    '',
    `Load: ${meta.settings.CONNECTIONS} connections on \`POST /score\` and ${meta.settings.HEALTH_RATE} req/s on \`GET /health\` at the same time, ${meta.settings.DURATION_SEC} s per round, ${meta.settings.ROUNDS} rounds in rotation; median of the rounds.`,
    '',
    '| Configuration | `/score` req/s | `/score` p99 ms | `/health` p50 / p99 ms | Event-loop delay p99 ms (under load) | Event-loop delay p99 ms (idle baseline) | Event-loop utilization | Errors + non-2xx (all rounds) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
  ].join('\n');
}

function importTables() {
  const { meta, dir } = latestRun('import', 3);
  const inputs = readJson(dir, 'inputs.json');
  const rows = meta.settings.SIZES.map((size) => {
    const get = (mode) => files(dir, `import-${mode}-${size}-`).map((f) => readJson(dir, f));
    const buffer = get('buffer');
    const stream = get('stream');
    const input = inputs.find((i) => i.rows === size);
    return `| ${size.toLocaleString('en-US')} | ${mib(buffer[0].fileBytes)} | ${mib(median(buffer.map((r) => r.maxRssBytes)))} | ${mib(median(stream.map((r) => r.maxRssBytes)))} | ${fmt(median(buffer.map((r) => r.elapsedMs)), 0)} | ${fmt(median(stream.map((r) => r.elapsedMs)), 0)} | \`${input.sha256.slice(0, 12)}\` |`;
  });
  const largest = Math.max(...meta.settings.SIZES);
  const cap = ['buffer', 'stream'].map((mode) => {
    const r = readJson(dir, `heapcap-${mode}-${largest}.json`);
    return `| ${mode} | ${r.completed ? 'completed' : 'crashed'} | ${r.exitCode} | ${r.completed ? mib(r.result.maxRssBytes) : '-'} |`;
  });
  return [
    machineLine(meta),
    '',
    `Seeded CSV files (seed ${meta.settings.SEED}); one fresh process per import; peak resident memory from \`process.resourceUsage().maxRSS\`; median of ${meta.settings.ROUNDS} rounds.`,
    '',
    '| Rows | File MiB | Buffer peak RSS MiB | Stream peak RSS MiB | Buffer time ms | Stream time ms | File sha256 (first 12) |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...rows,
    '',
    `Same import of ${largest.toLocaleString('en-US')} rows with the V8 heap capped at ${meta.settings.HEAP_CAP_MB} MB (\`--max-old-space-size=${meta.settings.HEAP_CAP_MB}\`):`,
    '',
    '| Mode | Outcome | Exit code | Peak RSS MiB |',
    '| --- | --- | ---: | ---: |',
    ...cap,
  ].join('\n');
}

function profileTable() {
  const { meta, dir } = latestRun('profile', 1);
  const blocks = ['inline', 'pool'].map((mode) => {
    const s = readJson(dir, `profile-summary-${mode}.json`);
    const rows = s.top.slice(0, 5).map((t) => `| ${mode} | \`${t.function}\` | ${t.percent}% |`);
    return rows.join('\n');
  });
  return [
    machineLine(meta),
    '',
    `Main-thread CPU profile of the scorer (built-in inspector, 1 ms sampling). The profile covers the first ${meta.settings.PROFILE_SECONDS} s after start-up, which include a ${meta.settings.LOAD_SECONDS} s load run on \`POST /score\` with ${meta.settings.connections} connections; the \`(idle)\` share is mostly the time before and after the load. The pool profile uses 1 worker thread. Top 5 functions by self time. Profiles: \`scorer-inline.cpuprofile\`, \`scorer-pool.cpuprofile\` (open in Chrome DevTools > Performance).`,
    '',
    '| Mode | Function (file:line in dist/) | Share of main-thread samples |',
    '| --- | --- | ---: |',
    ...blocks,
  ].join('\n');
}

const sections = { 'scoring-table': scoringTable(), 'import-table': importTables(), 'profile-table': profileTable() };

if (!existsSync(DOC)) {
  if (check) {
    console.log('no docs/performance.md; table check skipped');
  } else {
    for (const [name, body] of Object.entries(sections)) console.log(`## ${name}\n\n${body}\n`);
  }
  process.exit(0);
}

let doc = readFileSync(DOC, 'utf8');
const original = doc;
for (const [name, body] of Object.entries(sections)) {
  const re = new RegExp(`(<!-- BEGIN GENERATED: ${name} -->\\n)[\\s\\S]*?(<!-- END GENERATED: ${name} -->)`);
  if (!re.test(doc)) throw new Error(`docs/performance.md has no markers for ${name}`);
  doc = doc.replace(re, `$1${body}\n$2`);
}

if (check) {
  if (doc !== original) {
    console.error('docs/performance.md tables differ from results/raw. Run: npm run results:render');
    process.exit(1);
  }
  console.log('performance tables match the raw results');
} else {
  writeFileSync(DOC, doc);
  console.log('docs/performance.md tables rendered from results/raw');
}
