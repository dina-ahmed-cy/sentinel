import { Inject, Injectable } from '@nestjs/common';
import type { Transaction, TransactionSubmitted } from '../../shared/contracts/transaction';
import { LOGGER, type Logger } from '../../shared/logging/logger';
import { QUEUE_PUBLISHER, type QueuePublisher } from '../../shared/ports';

/**
 * Application service of the api: turns an accepted transaction into a
 * TransactionSubmitted event and publishes it. It does not score and does not
 * touch the decision table; the scorer owns both. The caller gets 202 Accepted
 * as soon as the event is on the queue.
 */
@Injectable()
export class TransactionsService {
  constructor(
    @Inject(QUEUE_PUBLISHER) private readonly publisher: QueuePublisher,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async submit(transaction: Transaction, correlationId: string): Promise<TransactionSubmitted> {
    const event: TransactionSubmitted = {
      type: 'TransactionSubmitted',
      version: 1,
      correlationId,
      source: 'live',
      submittedAt: new Date().toISOString(),
      transaction,
    };
    await this.publisher.publish(event);
    this.logger.info({ transactionId: transaction.transactionId, correlationId }, 'transaction published');
    return event;
  }
}
