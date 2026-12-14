import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { validateTransaction, validateTransactionSubmitted } from '../src/shared/contracts/validate';
import { evaluateRules, RULE_SCORE_CAP } from '../src/scorer/domain/rules';
import { runRiskModel } from '../src/scorer/domain/risk-model';
import { MODEL_SCORE_MAX, scoreRulesOnly, scoreTransaction, verdictFor } from '../src/scorer/domain/score';
import { riskyTx, tx } from './helpers';

const thresholds = { review: 40, block: 70 };

describe('rules', () => {
  it('gives an ordinary domestic purchase no rule points', () => {
    assert.deepEqual(evaluateRules(tx()), { score: 0, reasons: [] });
  });

  it('adds points and reasons for each risk signal, capped at 60', () => {
    const result = evaluateRules(riskyTx());
    assert.equal(result.score, RULE_SCORE_CAP);
    assert.deepEqual(result.reasons, [
      'amount_over_5000',
      'foreign_country',
      'high_risk_merchant_category',
      'online_cross_border',
      'night_time_utc',
    ]);
  });

  it('uses the lower amount band between 1000 and 4999.99', () => {
    assert.deepEqual(evaluateRules(tx({ amount: 1000 })), { score: 15, reasons: ['amount_over_1000'] });
  });
});

describe('verdict thresholds', () => {
  it('maps scores to approve, review and block at the boundaries', () => {
    assert.equal(verdictFor(39.99, thresholds), 'approve');
    assert.equal(verdictFor(40, thresholds), 'review');
    assert.equal(verdictFor(69.99, thresholds), 'review');
    assert.equal(verdictFor(70, thresholds), 'block');
  });
});

describe('synthetic risk model', () => {
  it('is deterministic for the same transaction', () => {
    assert.equal(runRiskModel(tx(), 50), runRiskModel(tx(), 50));
  });

  it('returns a value between 0 and 1', () => {
    for (let i = 0; i < 20; i++) {
      const p = runRiskModel(tx({ transactionId: `t-${i}`, cardRef: `card-${i}` }), 20);
      assert.ok(p >= 0 && p <= 1, `out of range: ${p}`);
    }
  });
});

describe('scoreTransaction', () => {
  it('combines rule and model scores within 0-100', () => {
    const r = scoreTransaction(riskyTx(), thresholds, 50);
    assert.equal(r.ruleScore, 60);
    assert.ok(r.modelScore >= 0 && r.modelScore <= MODEL_SCORE_MAX);
    assert.equal(r.score, Math.min(100, Math.round((r.ruleScore + r.modelScore) * 100) / 100));
    assert.equal(r.verdict, verdictFor(r.score, thresholds));
  });

  it('blocks the risky transaction and approves the ordinary one', () => {
    assert.equal(scoreTransaction(riskyTx(), thresholds, 50).verdict, 'block');
    assert.equal(scoreTransaction(tx(), thresholds, 50).verdict, 'approve');
  });

  it('rules-only score has no model component', () => {
    const r = scoreRulesOnly(riskyTx(), thresholds);
    assert.equal(r.modelScore, 0);
    assert.equal(r.score, 60);
    assert.equal(r.verdict, 'review');
  });
});

describe('transaction validation', () => {
  it('accepts a valid transaction', () => {
    assert.equal(validateTransaction(tx()).ok, true);
  });

  it('reports every invalid field', () => {
    const result = validateTransaction({ transactionId: 'bad id!', amount: 0, channel: 'atm' });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.errors.length, 9);
  });

  it('rejects timestamps without a time zone and impossible dates', () => {
    assert.equal(validateTransaction(tx({ occurredAt: '2026-12-14T10:00:00' })).ok, false);
    assert.equal(validateTransaction(tx({ occurredAt: '2026-13-40T10:00:00Z' })).ok, false);
  });

  it('rejects amounts above the maximum', () => {
    assert.equal(validateTransaction(tx({ amount: 1_000_001 })).ok, false);
  });

  it('validates the queue message envelope', () => {
    const good = { type: 'TransactionSubmitted', version: 1, correlationId: 'c-1', source: 'live', submittedAt: 'x', transaction: tx() };
    assert.equal(validateTransactionSubmitted(good).ok, true);
    const bad = validateTransactionSubmitted({ ...good, version: 2, transaction: { ...tx(), amount: -5 } });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.deepEqual(bad.errors, ['version must be 1', 'transaction.amount must be a number greater than 0 and at most 1000000']);
  });
});
