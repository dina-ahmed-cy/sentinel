import { Inject, Injectable } from '@nestjs/common';
import type { Decision, TransactionSubmitted } from '../../shared/contracts/transaction';
import { LOGGER, type Logger } from '../../shared/logging/logger';
import { ALERT_PUBLISHER, DECISION_STORE, type AlertPublisher, type DecisionStore } from '../../shared/ports';
import { ScoringService } from '../scoring/scoring.service';

export type HandleOutcome = 'created' | 'duplicate';

/**
 * Application service for one TransactionSubmitted event:
 * score it, store the decision once, and alert on "block".
 *
 * Delivery from SQS is at-least-once. The store's conditional write makes the
 * decision idempotent, and an alert is sent only when the decision was newly
 * created, so a redelivered message produces no second decision and no second alert.
 * Trade-off: if the SNS publish fails after the decision is stored, the error is
 * logged and the message is still acknowledged, so that one alert is not retried.
 * The decision itself is never lost.
 */
@Injectable()
export class DecisionService {
  processed = 0;
  duplicates = 0;

  constructor(
    private readonly scoring: ScoringService,
    @Inject(DECISION_STORE) private readonly store: DecisionStore,
    @Inject(ALERT_PUBLISHER) private readonly alerts: AlertPublisher,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async handle(event: TransactionSubmitted): Promise<HandleOutcome> {
    const { transaction, correlationId } = event;
    const result = await this.scoring.score(transaction);
    const decision: Decision = {
      transactionId: transaction.transactionId,
      cardRef: transaction.cardRef,
      correlationId,
      score: result.score,
      ruleScore: result.ruleScore,
      modelScore: result.modelScore,
      verdict: result.verdict,
      reasons: result.reasons,
      scoredAt: new Date().toISOString(),
    };

    const created = await this.store.saveIfAbsent(decision);
    if (!created) {
      this.duplicates++;
      this.logger.info({ transactionId: transaction.transactionId, correlationId }, 'duplicate delivery ignored');
      return 'duplicate';
    }
    this.processed++;
    this.logger.info(
      { transactionId: transaction.transactionId, correlationId, verdict: decision.verdict, score: decision.score },
      'decision stored',
    );

    if (decision.verdict === 'block' && event.source === 'live') {
      try {
        await this.alerts.publishHighRisk(decision);
      } catch (error) {
        this.logger.error({ err: error, transactionId: transaction.transactionId, correlationId }, 'alert publish failed');
      }
    }
    return 'created';
  }

  getDecision(transactionId: string): Promise<Decision | undefined> {
    return this.store.getDecision(transactionId);
  }
}
