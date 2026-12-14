import type { Thresholds, Transaction, Verdict } from '../../shared/contracts/transaction';
import { evaluateRules } from './rules';
import { runRiskModel } from './risk-model';

export type { Thresholds };

export interface ScoreResult {
  transactionId: string;
  score: number;
  ruleScore: number;
  modelScore: number;
  verdict: Verdict;
  reasons: string[];
}

export const MODEL_SCORE_MAX = 40;

export function verdictFor(score: number, thresholds: Thresholds): Verdict {
  if (score >= thresholds.block) return 'block';
  if (score >= thresholds.review) return 'review';
  return 'approve';
}

/**
 * Full score: rules (0-60) plus the synthetic model (0-40).
 * Pure and deterministic. This is the function that runs either on the main
 * thread (SCORING_MODE=inline) or in a worker thread (SCORING_MODE=pool).
 */
export function scoreTransaction(tx: Transaction, thresholds: Thresholds, modelPasses?: number): ScoreResult {
  const rules = evaluateRules(tx);
  const probability = runRiskModel(tx, modelPasses);
  const modelScore = Math.round(probability * MODEL_SCORE_MAX * 100) / 100;
  const score = Math.min(100, Math.round((rules.score + modelScore) * 100) / 100);
  const reasons = [...rules.reasons];
  if (modelScore >= MODEL_SCORE_MAX * 0.75) reasons.push('model_high_risk');
  return {
    transactionId: tx.transactionId,
    score,
    ruleScore: rules.score,
    modelScore,
    verdict: verdictFor(score, thresholds),
    reasons,
  };
}

/**
 * Rules-only score, used by the bulk import. Replaying historical rows is about
 * reading data efficiently (bottleneck 2), so it skips the CPU-heavy model.
 */
export function scoreRulesOnly(tx: Transaction, thresholds: Thresholds): ScoreResult {
  const rules = evaluateRules(tx);
  return {
    transactionId: tx.transactionId,
    score: rules.score,
    ruleScore: rules.score,
    modelScore: 0,
    verdict: verdictFor(rules.score, thresholds),
    reasons: rules.reasons,
  };
}
