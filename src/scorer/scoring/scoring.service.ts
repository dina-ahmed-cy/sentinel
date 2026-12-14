import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { join } from 'node:path';
import { Piscina } from 'piscina';
import { APP_CONFIG, type AppConfig, type ScoringMode } from '../../shared/config/app-config';
import type { Transaction } from '../../shared/contracts/transaction';
import { scoreTransaction, type ScoreResult } from '../domain/score';
import type { ScoreTask } from './score-task';

/**
 * Runs the CPU-heavy score in one of two modes (bottleneck 1):
 *
 *  - inline: on the main thread. Each call blocks the event loop for the whole
 *    model run, so other requests (including /health) wait behind it.
 *  - pool:   in a piscina pool of worker_threads. The main thread only posts
 *    the task and awaits the result, so the event loop stays responsive.
 *
 * Both modes call the same pure function and return identical results
 * (checked by test/scoring-modes.test.ts).
 */
@Injectable()
export class ScoringService implements OnModuleDestroy {
  readonly mode: ScoringMode;
  private readonly pool?: Piscina;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.mode = config.scoringMode;
    if (this.mode === 'pool') {
      this.pool = new Piscina({
        // Compiled file next to this one in dist/. The build is plain tsc (no bundler), so the file exists.
        filename: join(__dirname, 'score.worker.js'),
        minThreads: config.poolSize,
        maxThreads: config.poolSize,
        // Without this, piscina moves a queued task it cannot hand to a busy worker to the
        // back of the queue. Under steady load some requests were pushed back again and
        // again and timed out (found by the pool-1 benchmark).
        stricterFIFO: true,
      });
    }
  }

  async score(transaction: Transaction): Promise<ScoreResult> {
    if (this.pool) {
      const task: ScoreTask = { transaction, thresholds: this.config.thresholds, modelPasses: this.config.modelPasses };
      return (await this.pool.run(task)) as ScoreResult;
    }
    return scoreTransaction(transaction, this.config.thresholds, this.config.modelPasses);
  }

  stats(): { mode: ScoringMode; threads: number; queued: number; completed: number } {
    if (!this.pool) return { mode: this.mode, threads: 0, queued: 0, completed: 0 };
    return {
      mode: this.mode,
      threads: this.pool.threads.length,
      queued: this.pool.queueSize,
      completed: this.pool.completed,
    };
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.destroy();
  }
}
