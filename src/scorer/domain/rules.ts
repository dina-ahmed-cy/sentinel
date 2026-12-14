import type { Transaction } from '../../shared/contracts/transaction';

/**
 * Deterministic, explainable rules. Cheap to run (microseconds).
 * Each rule adds points and a reason. The total is capped at 60, so the
 * synthetic model (up to 40 points) can still change the verdict.
 */

/** Merchant category codes commonly treated as higher risk (gambling, money transfer, crypto, jewellery). */
const HIGH_RISK_MCC = new Set(['7995', '4829', '6051', '5944']);

export interface RuleResult {
  score: number;
  reasons: string[];
}

export const RULE_SCORE_CAP = 60;

export function evaluateRules(tx: Transaction): RuleResult {
  let score = 0;
  const reasons: string[] = [];

  if (tx.amount >= 5000) {
    score += 30;
    reasons.push('amount_over_5000');
  } else if (tx.amount >= 1000) {
    score += 15;
    reasons.push('amount_over_1000');
  }

  if (tx.country !== tx.homeCountry) {
    score += 15;
    reasons.push('foreign_country');
  }

  if (HIGH_RISK_MCC.has(tx.merchantCategory)) {
    score += 15;
    reasons.push('high_risk_merchant_category');
  }

  if (tx.channel === 'online' && tx.country !== tx.homeCountry) {
    score += 10;
    reasons.push('online_cross_border');
  }

  const hour = new Date(tx.occurredAt).getUTCHours();
  if (hour >= 0 && hour < 5) {
    score += 5;
    reasons.push('night_time_utc');
  }

  return { score: Math.min(score, RULE_SCORE_CAP), reasons };
}
