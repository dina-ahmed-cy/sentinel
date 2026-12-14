/**
 * Worker-thread entry point for the piscina pool (SCORING_MODE=pool).
 *
 * Each worker thread has its own V8 isolate and event loop. The CPU-heavy
 * scoring runs here, so the scorer's main thread stays free to accept HTTP
 * requests and SQS messages. The task and the result cross the thread
 * boundary by structured clone (plain JSON-like objects).
 *
 * This calls exactly the same pure function as the inline mode.
 */
import { scoreTransaction, type ScoreResult } from '../domain/score';
import type { ScoreTask } from './score-task';

function scoreTask(task: ScoreTask): ScoreResult {
  return scoreTransaction(task.transaction, task.thresholds, task.modelPasses);
}

export = scoreTask;
