import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';
import { ScoringService } from '../src/scorer/scoring/scoring.service';
import { riskyTx, testConfig, tx } from './helpers';

describe('scoring modes (bottleneck 1 before/after)', () => {
  const inline = new ScoringService(testConfig('scorer', { SCORING_MODE: 'inline', MODEL_PASSES: '50' }));
  const pool = new ScoringService(testConfig('scorer', { SCORING_MODE: 'pool', MODEL_PASSES: '50', POOL_SIZE: '2' }));
  after(() => pool.onModuleDestroy());

  it('inline and worker-pool modes return identical results', async () => {
    const samples = [tx(), riskyTx()];
    for (let i = 0; i < 20; i++) samples.push(tx({ transactionId: `t-${i}`, cardRef: `card-${i}`, amount: 50 + i * 400 }));
    for (const sample of samples) {
      assert.deepEqual(await pool.score(sample), await inline.score(sample));
    }
  });

  it('the pool really runs on worker threads', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => pool.score(tx({ transactionId: `p-${i}` }))));
    const stats = pool.stats();
    assert.equal(stats.mode, 'pool');
    assert.equal(stats.threads, 2);
    assert.ok(stats.completed >= 8, `completed=${stats.completed}`);
  });

  it('inline mode has no pool', () => {
    assert.deepEqual(inline.stats(), { mode: 'inline', threads: 0, queued: 0, completed: 0 });
  });
});

describe('worker pool queue order', () => {
  const single = new ScoringService(testConfig('scorer', { SCORING_MODE: 'pool', MODEL_PASSES: '50', POOL_SIZE: '1' }));
  after(() => single.onModuleDestroy());

  it('finishes queued tasks in the order they were submitted (stricterFIFO)', async () => {
    await single.score(tx()); // the worker is up before the burst
    const finished: number[] = [];
    // Waves of tasks arrive while earlier ones are still queued, like requests under load.
    const tasks: Promise<void>[] = [];
    for (let wave = 0; wave < 5; wave++) {
      for (let i = 0; i < 8; i++) {
        const n = wave * 8 + i;
        tasks.push(single.score(tx({ transactionId: `fifo-${n}` })).then(() => void finished.push(n)));
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(tasks);
    assert.deepEqual(finished, Array.from({ length: 40 }, (_, n) => n));
  });
});
