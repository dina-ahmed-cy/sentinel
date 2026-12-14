import { Inject, Injectable } from '@nestjs/common';
import { parse } from 'csv-parse';
import { parse as parseSync } from 'csv-parse/sync';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { APP_CONFIG, type AppConfig, type ImportMode } from '../../shared/config/app-config';
import type { ImportReport } from '../../shared/contracts/transaction';
import { DECISION_STORE, OBJECT_STORE, type DecisionStore, type ObjectStore } from '../../shared/ports';
import { ImportAggregator } from './import-aggregator';

const CSV_OPTIONS = { columns: true, skip_empty_lines: true, trim: true } as const;

/**
 * Bulk replay of historical transactions from a CSV object (bottleneck 2).
 *
 *  - buffer: reads the whole object into one Buffer, then parses it into an
 *    array holding every row. Memory grows with the file size.
 *  - stream: pipes the object through the streaming CSV parser into a
 *    Writable that scores one row at a time. stream.pipeline propagates
 *    backpressure: when the sink is busy the parser pauses, and the parser
 *    pauses the file (or S3 socket) read. Memory stays flat.
 *
 * Both modes use the same parser options and the same aggregator, so the only
 * difference is the I/O strategy. Rows are scored with the rules only and
 * summarised into one report; rows are not stored one by one.
 */
@Injectable()
export class ImportService {
  constructor(
    @Inject(OBJECT_STORE) private readonly objects: ObjectStore,
    @Inject(DECISION_STORE) private readonly store: DecisionStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async run(objectKey: string, mode: ImportMode = this.config.importMode, importId: string = randomUUID()): Promise<ImportReport> {
    const startedAt = new Date();
    const aggregator = new ImportAggregator(this.config.thresholds);
    if (mode === 'buffer') {
      await this.runBuffered(objectKey, aggregator);
    } else {
      await this.runStreamed(objectKey, aggregator);
    }
    const finishedAt = new Date();
    const report: ImportReport = {
      importId,
      objectKey,
      mode,
      ...aggregator.summary(),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
    await this.store.saveImportReport(report);
    return report;
  }

  getReport(importId: string): Promise<ImportReport | undefined> {
    return this.store.getImportReport(importId);
  }

  /** "Before": whole file in memory, then every row in memory. */
  private async runBuffered(objectKey: string, aggregator: ImportAggregator): Promise<void> {
    const content = await this.objects.readAll(objectKey);
    const rows = parseSync(content, CSV_OPTIONS) as Record<string, string>[];
    for (const row of rows) aggregator.add(row);
  }

  /** "After": one row at a time, with backpressure from the sink to the source. */
  private async runStreamed(objectKey: string, aggregator: ImportAggregator): Promise<void> {
    const source = await this.objects.openStream(objectKey);
    const sink = new Writable({
      objectMode: true,
      highWaterMark: 64,
      write(row: Record<string, string>, _encoding, callback) {
        try {
          aggregator.add(row);
          callback();
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    await pipeline(source, parse(CSV_OPTIONS), sink);
  }
}
