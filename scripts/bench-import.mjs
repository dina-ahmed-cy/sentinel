// Bottleneck 2 benchmark: reading the whole CSV into memory vs streaming it.
//
// Seeded CSV files of three sizes are generated under data/bench/ (not
// committed; regenerate with the same seed to get the same sha256). Each
// import runs in a fresh process (dist/src/scorer/imports/import-cli.js), and
// the process's peak resident memory (maxRSS) is recorded.
//
// A second experiment runs both modes on the largest file with the V8 heap
// capped at 64 MB (--max-old-space-size=64): the exit code shows which mode
// can work within a fixed memory budget.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, startRun, writeJson } from './lib/bench-utils.mjs';

const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const SIZES = (process.env.BENCH_SIZES ?? '100000,250000,500000').split(',').map(Number);
const SEED = 42;
const HEAP_CAP_MB = 64;

const { dir, runId } = startRun('import', { ROUNDS, SIZES, SEED, HEAP_CAP_MB });
console.log(`run ${runId}`);

const files = {};
for (const rows of SIZES) {
  const out = join(ROOT, 'data', 'bench', `tx-${rows}-seed${SEED}.csv`);
  const hashFile = `${out}.json`;
  if (!existsSync(out) || !existsSync(hashFile)) {
    const gen = spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-csv.mjs'), '--rows', String(rows), '--seed', String(SEED), '--out', out], { encoding: 'utf8' });
    if (gen.status !== 0) throw new Error(gen.stderr);
    writeFileSync(hashFile, gen.stdout);
  }
  files[rows] = { path: out, ...JSON.parse(readFileSync(hashFile, 'utf8')) };
}
writeJson(dir, 'inputs.json', Object.values(files).map(({ path, ...rest }) => ({ ...rest, out: rest.out.replace(ROOT, '').replace(/\\/g, '/') })));

function runImport(mode, file, extraNodeArgs = []) {
  const res = spawnSync(process.execPath, [...extraNodeArgs, join(ROOT, 'dist', 'src', 'scorer', 'imports', 'import-cli.js'), '--mode', mode, '--file', file], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return { status: res.status, signal: res.signal, stdout: res.stdout.trim(), stderrTail: res.stderr.trim().split('\n').slice(-6).join('\n') };
}

for (let round = 1; round <= ROUNDS; round++) {
  for (const rows of SIZES) {
    for (const mode of ['buffer', 'stream']) {
      const res = runImport(mode, files[rows].path);
      if (res.status !== 0) throw new Error(`${mode} ${rows} failed: ${res.stderrTail}`);
      const result = { round, rows, fileBytes: statSync(files[rows].path).size, ...JSON.parse(res.stdout) };
      writeJson(dir, `import-${mode}-${rows}-r${round}.json`, result);
      console.log(`${mode} ${rows} r${round}: peak RSS ${(result.maxRssBytes / 2 ** 20).toFixed(1)} MiB, ${result.elapsedMs} ms`);
    }
  }
}

// Fixed memory budget experiment on the largest file.
const largest = Math.max(...SIZES);
for (const mode of ['buffer', 'stream']) {
  const res = runImport(mode, files[largest].path, [`--max-old-space-size=${HEAP_CAP_MB}`]);
  const ok = res.status === 0;
  const outcome = {
    mode,
    rows: largest,
    heapCapMb: HEAP_CAP_MB,
    exitCode: res.status,
    completed: ok,
    result: ok ? JSON.parse(res.stdout) : null,
    stderrTail: ok ? '' : res.stderrTail,
  };
  writeJson(dir, `heapcap-${mode}-${largest}.json`, outcome);
  console.log(`heap cap ${HEAP_CAP_MB} MB, ${mode}: ${ok ? 'completed' : `failed (exit ${res.status})`}`);
}
console.log(`raw results in results/raw/${runId}`);
