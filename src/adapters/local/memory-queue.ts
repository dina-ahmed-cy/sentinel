import type { TransactionSubmitted } from '../../shared/contracts/transaction';
import type { Logger } from '../../shared/logging/logger';
import type { QueueConsumer, ReceivedMessage } from '../../shared/ports';

/**
 * Local stand-in for SQS, hosted inside the scorer process. The api service's
 * local publisher (HttpQueuePublisher) adds messages through the scorer's
 * internal route, so locally the two services still run as two processes and
 * talk only through a queue.
 *
 * It does NOT reproduce SQS semantics: there is no visibility timeout,
 * no redelivery and no dead-letter queue. Messages live in memory only.
 */
export class InMemoryQueue implements QueueConsumer {
  private readonly messages: TransactionSubmitted[] = [];
  private handler?: (message: ReceivedMessage) => Promise<void>;
  private maxInFlight = 1;
  private inFlight = 0;
  private running = false;

  constructor(private readonly logger: Logger) {}

  enqueue(message: TransactionSubmitted): void {
    this.messages.push(message);
    this.drain();
  }

  get depth(): number {
    return this.messages.length;
  }

  start(handler: (message: ReceivedMessage) => Promise<void>, maxInFlight: number): void {
    this.handler = handler;
    this.maxInFlight = maxInFlight;
    this.running = true;
    this.drain();
  }

  async stop(): Promise<void> {
    this.running = false;
    const deadline = Date.now() + 10_000;
    while (this.inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private drain(): void {
    while (this.running && this.handler && this.inFlight < this.maxInFlight && this.messages.length > 0) {
      const body = this.messages.shift() as TransactionSubmitted;
      this.inFlight++;
      const handler = this.handler;
      void handler({ body, ack: async () => undefined })
        .catch((error: unknown) =>
          this.logger.error({ err: error, correlationId: body.correlationId }, 'local handler failed; message dropped (no redelivery locally)'),
        )
        .finally(() => {
          this.inFlight--;
          this.drain();
        });
    }
  }
}
