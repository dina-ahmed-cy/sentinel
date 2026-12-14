/**
 * Runs one bulk import outside the HTTP server, for the memory benchmark
 * (scripts/bench-import.mjs). Each run is a fresh process, so its peak memory
 * belongs to that run only.
 *
 *   node dist/src/scorer/imports/import-cli.js --mode buffer|stream --file <path.csv>
 *
 * Prints one JSON line: the import report plus memory figures.
 * maxRssBytes is the operating system's peak resident set size for the
 * process (process.resourceUsage().maxRSS), so it also captures the peak
 * reached inside synchronous code, where a timer-based sampler cannot run.
 */
import { basename, dirname } from 'node:path';
import { FsObjectStore } from '../../adapters/local/fs-object-store';
import { MemoryDecisionStore } from '../../adapters/local/memory-decision-store';
import { loadConfigFromEnv, type ImportMode } from '../../shared/config/app-config';
import { ImportService } from './import.service';

async function main(): Promise<void> {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > -1 ? process.argv[i + 1] : undefined;
  };
  const mode = arg('mode') as ImportMode;
  const file = arg('file');
  if ((mode !== 'buffer' && mode !== 'stream') || !file) {
    throw new Error('usage: import-cli --mode buffer|stream --file <path.csv>');
  }

  const config = loadConfigFromEnv('scorer', { ADAPTERS: 'local', LOG_LEVEL: 'silent' });
  const service = new ImportService(new FsObjectStore(dirname(file)), new MemoryDecisionStore(), config);

  const baselineRssBytes = process.resourceUsage().maxRSS * 1024;
  const started = process.hrtime.bigint();
  const report = await service.run(basename(file), mode, `bench-${mode}`);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const memoryAfter = process.memoryUsage();

  console.log(
    JSON.stringify({
      mode,
      file: basename(file),
      rows: report.rows,
      invalidRows: report.invalidRows,
      verdicts: report.verdicts,
      elapsedMs: Math.round(elapsedMs),
      rowsPerSec: Math.round(report.rows / (elapsedMs / 1000)),
      baselineRssBytes,
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
      heapUsedAfterBytes: memoryAfter.heapUsed,
      node: process.version,
      maxOldSpaceSizeFlag: process.execArgv.find((a) => a.startsWith('--max-old-space-size')) ?? null,
    }),
  );
}

main().catch((error: unknown) => {
  console.error(String(error));
  process.exit(1);
});
