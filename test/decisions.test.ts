import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';
import { LogAlertPublisher } from '../src/adapters/local/log-alert-publisher';
import { MemoryDecisionStore } from '../src/adapters/local/memory-decision-store';
import { AlertThrottle } from '../src/scorer/decisions/alert-throttle';
import { DecisionService } from '../src/scorer/decisions/decision.service';
import { ScoringService } from '../src/scorer/scoring/scoring.service';
import type { TransactionSubmitted } from '../src/shared/contracts/transaction';
import { riskyTx, silentLogger, testConfig, tx } from './helpers';

function event(transaction = tx(), source: 'live' | 'replay' = 'live'): TransactionSubmitted {
  return { type: 'TransactionSubmitted', version: 1, correlationId: `c-${transaction.transactionId}`, source, submittedAt: '2026-12-14T10:00:00Z', transaction };
}

describe('decision handling', () => {
  const scoring = new ScoringService(testConfig('scorer', { SCORING_MODE: 'inline', MODEL_PASSES: '20' }));
  after(() => scoring.onModuleDestroy());

  it('stores a decision once and ignores a redelivered duplicate', async () => {
    const store = new MemoryDecisionStore();
    const alerts = new LogAlertPublisher(silentLogger);
    const service = new DecisionService(scoring, store, alerts, silentLogger);
    assert.equal(await service.handle(event(riskyTx())), 'created');
    assert.equal(await service.handle(event(riskyTx())), 'duplicate');
    assert.equal(alerts.published.length, 1, 'exactly one alert for the duplicate delivery');
    assert.equal((await store.getDecision('t-risky'))?.verdict, 'block');
  });

  it('does not alert for approved transactions or replayed ones', async () => {
    const alerts = new LogAlertPublisher(silentLogger);
    const service = new DecisionService(scoring, new MemoryDecisionStore(), alerts, silentLogger);
    await service.handle(event(tx()));
    await service.handle(event(riskyTx({ transactionId: 'replayed' }), 'replay'));
    assert.equal(alerts.published.length, 0);
  });

  it('keeps the decision when the alert publisher fails', async () => {
    const store = new MemoryDecisionStore();
    const failing = { publishHighRisk: async () => { throw new Error('sns down'); } };
    const service = new DecisionService(scoring, store, failing, silentLogger);
    assert.equal(await service.handle(event(riskyTx())), 'created');
    assert.ok(await store.getDecision('t-risky'));
  });
});

describe('alert throttle', () => {
  it('sends at most N alerts per rolling minute and counts the rest', async () => {
    let now = 0;
    const inner = new LogAlertPublisher(silentLogger);
    const throttle = new AlertThrottle(inner, 3, silentLogger, () => now);
    const decision = { transactionId: 'x', cardRef: 'c', correlationId: 'c', score: 90, ruleScore: 60, modelScore: 30, verdict: 'block' as const, reasons: [], scoredAt: '' };
    for (let i = 0; i < 5; i++) await throttle.publishHighRisk(decision);
    assert.equal(inner.published.length, 3);
    assert.equal(throttle.suppressed, 2);
    now = 60_001;
    await throttle.publishHighRisk(decision);
    assert.equal(inner.published.length, 4, 'window has rolled over');
  });
});
