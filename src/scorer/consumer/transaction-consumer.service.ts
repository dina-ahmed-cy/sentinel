import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../shared/config/app-config';
import { validateTransactionSubmitted } from '../../shared/contracts/validate';
import { LOGGER, type Logger } from '../../shared/logging/logger';
import { QUEUE_CONSUMER, type QueueConsumer, type ReceivedMessage } from '../../shared/ports';
import { DecisionService } from '../decisions/decision.service';

/**
 * Event-driven entry point of the scorer: consumes TransactionSubmitted
 * events from the queue port (SQS in AWS, in-memory locally).
 *
 * At most CONSUMER_CONCURRENCY messages are processed at once. By default this
 * equals the worker pool size, so the consumer pulls only as much work as the
 * pool can run (backpressure from the pool to the queue).
 */
@Injectable()
export class TransactionConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  rejected = 0;

  constructor(
    @Inject(QUEUE_CONSUMER) private readonly queue: QueueConsumer,
    private readonly decisions: DecisionService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onApplicationBootstrap(): void {
    this.queue.start((message) => this.onMessage(message), this.config.consumerConcurrency);
    this.logger.info({ maxInFlight: this.config.consumerConcurrency, adapters: this.config.adapters }, 'queue consumer started');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue.stop();
    this.logger.info('queue consumer stopped');
  }

  private async onMessage(message: ReceivedMessage): Promise<void> {
    const parsed = validateTransactionSubmitted(message.body);
    if (!parsed.ok) {
      // Not acknowledged: in AWS, SQS moves it to the dead-letter queue after
      // 3 receives (maxReceiveCount), where it can be inspected.
      this.rejected++;
      this.logger.error({ errors: parsed.errors }, 'invalid message rejected; left for the dead-letter queue');
      return;
    }
    await this.decisions.handle(parsed.value);
    await message.ack();
  }
}
