import type { Thresholds, Transaction } from '../../shared/contracts/transaction';

/** The message posted to a worker thread: plain data, copied by structured clone. */
export interface ScoreTask {
  transaction: Transaction;
  thresholds: Thresholds;
  modelPasses: number;
}
