import type { Decision } from '../../shared/contracts/transaction';
import type { Logger } from '../../shared/logging/logger';
import type { AlertPublisher } from '../../shared/ports';

/**
 * Caps alerts at `perMinute` in any rolling 60-second window, so a burst of
 * high-risk transactions cannot flood the alert inbox or the SNS email quota.
 * Suppressed alerts are counted and logged, not lost silently.
 */
export class AlertThrottle implements AlertPublisher {
  private sentAt: number[] = [];
  suppressed = 0;

  constructor(
    private readonly inner: AlertPublisher,
    private readonly perMinute: number,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async publishHighRisk(decision: Decision): Promise<void> {
    const t = this.now();
    this.sentAt = this.sentAt.filter((s) => t - s < 60_000);
    if (this.sentAt.length >= this.perMinute) {
      this.suppressed++;
      this.logger.warn(
        { transactionId: decision.transactionId, correlationId: decision.correlationId, suppressedTotal: this.suppressed },
        'alert suppressed by rate limit',
      );
      return;
    }
    this.sentAt.push(t);
    await this.inner.publishHighRisk(decision);
  }
}
