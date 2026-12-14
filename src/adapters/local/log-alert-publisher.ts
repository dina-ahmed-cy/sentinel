import type { Decision } from '../../shared/contracts/transaction';
import type { Logger } from '../../shared/logging/logger';
import type { AlertPublisher } from '../../shared/ports';

/** Local stand-in for SNS: writes the alert to the log. */
export class LogAlertPublisher implements AlertPublisher {
  readonly published: Decision[] = [];

  constructor(private readonly logger: Logger) {}

  async publishHighRisk(decision: Decision): Promise<void> {
    this.published.push(decision);
    this.logger.warn(
      { transactionId: decision.transactionId, verdict: decision.verdict, score: decision.score, correlationId: decision.correlationId },
      'high-risk alert (local adapter, not sent)',
    );
  }
}
