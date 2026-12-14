import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FsObjectStore } from '../src/adapters/local/fs-object-store';
import { MemoryDecisionStore } from '../src/adapters/local/memory-decision-store';
import { ImportService } from '../src/scorer/imports/import.service';
import { testConfig } from './helpers';

const HEADER = 'transactionId,cardRef,amount,currency,merchantCategory,country,homeCountry,channel,occurredAt';

describe('bulk import (bottleneck 2 before/after)', () => {
  let dir: string;
  let service: ImportService;
  let store: MemoryDecisionStore;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-import-'));
    const lines = [HEADER];
    for (let i = 0; i < 2000; i++) {
      const risky = i % 10 === 0;
      lines.push(
        [`t-${i}`, `card-${i % 50}`, risky ? 7200 + i : 40 + i, 'EGP', risky ? '7995' : '5411', risky ? 'AE' : 'EG', 'EG', risky ? 'online' : 'card_present', '2026-12-14T10:00:00Z'].join(','),
      );
    }
    lines.push('bad-row!,card,-5,EGP,5411,EG,EG,online,not-a-date');
    writeFileSync(join(dir, 'sample.csv'), lines.join('\n') + '\n');
    store = new MemoryDecisionStore();
    service = new ImportService(new FsObjectStore(dir), store, testConfig('scorer'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('buffer and stream modes produce the same summary', async () => {
    const a = await service.run('sample.csv', 'buffer', 'imp-a');
    const b = await service.run('sample.csv', 'stream', 'imp-b');
    const pick = (r: typeof a) => ({ rows: r.rows, invalidRows: r.invalidRows, verdicts: r.verdicts, topFlagged: r.topFlagged });
    assert.deepEqual(pick(a), pick(b));
    assert.equal(a.rows, 2001);
    assert.equal(a.invalidRows, 1);
    assert.equal(a.verdicts.approve + a.verdicts.review + a.verdicts.block, 2000);
    assert.equal(a.verdicts.review, 200);
    assert.equal(a.topFlagged.length, 5);
  });

  it('stores the report so it can be read back', async () => {
    const report = await service.run('sample.csv', 'stream', 'imp-c');
    assert.deepEqual(await store.getImportReport('imp-c'), report);
  });

  it('fails cleanly for a missing object', async () => {
    await assert.rejects(service.run('missing.csv', 'stream'), /ENOENT/);
    await assert.rejects(service.run('missing.csv', 'buffer'), /ENOENT/);
  });

  it('refuses object keys that escape the data directory', async () => {
    await assert.rejects(service.run('../outside.csv', 'stream'), /escapes the data directory/);
  });
});
