import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { TransactionSubmitted } from '../../shared/contracts/transaction';
import type { Logger } from '../../shared/logging/logger';
import type { QueueConsumer, QueuePublisher, ReceivedMessage } from '../../shared/ports';

/** Publishes TransactionSubmitted events to the SQS queue (used by the api service). */
export class SqsQueuePublisher implements QueuePublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publish(message: TransactionSubmitted): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        MessageAttributes: {
          correlationId: { DataType: 'String', StringValue: message.correlationId },
          type: { DataType: 'String', StringValue: message.type },
        },
      }),
    );
  }
}

/**
 * Long-polling SQS consumer (used by the scorer service).
 *
 * - Long polling (WaitTimeSeconds=20) waits on the server instead of polling in a tight loop.
 * - Backpressure: it never holds more than `maxInFlight` messages, so the
 *   worker pool is not flooded. When all slots are busy it stops receiving.
 * - A message is deleted only after the handler acknowledges it. A handler
 *   failure leaves the message on the queue; it becomes visible again after the
 *   visibility timeout and moves to the dead-letter queue after 3 receives
 *   (redrive policy in infra/template.yaml).
 */
export class SqsQueueConsumer implements QueueConsumer {
  private running = false;
  private inFlight = 0;
  private slotWaiters: Array<() => void> = [];
  private abort = new AbortController();
  private loop?: Promise<void>;

  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
    private readonly logger: Logger,
  ) {}

  start(handler: (message: ReceivedMessage) => Promise<void>, maxInFlight: number): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.loop = this.receiveLoop(handler, maxInFlight);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort.abort();
    this.releaseSlotWaiters();
    await this.loop?.catch(() => undefined);
    const deadline = Date.now() + 10_000;
    while (this.inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private async receiveLoop(handler: (m: ReceivedMessage) => Promise<void>, maxInFlight: number): Promise<void> {
    while (this.running) {
      const free = maxInFlight - this.inFlight;
      if (free <= 0) {
        await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
        continue;
      }
      let messages: Message[] = [];
      try {
        const result = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: Math.min(10, free),
            WaitTimeSeconds: 20,
            MessageAttributeNames: ['All'],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = result.Messages ?? [];
        if (messages.length === 0) {
          // Long polling normally waits up to 20 s on the server. If an empty
          // response ever comes back at once, yield to the event loop so this
          // loop can never starve timers and I/O.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } catch (error) {
        if (!this.running) break;
        this.logger.error({ err: error }, 'sqs receive failed; retrying in 1s');
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      for (const message of messages) {
        this.inFlight++;
        void this.handleOne(message, handler).finally(() => {
          this.inFlight--;
          this.slotWaiters.shift()?.();
        });
      }
    }
  }

  private async handleOne(message: Message, handler: (m: ReceivedMessage) => Promise<void>): Promise<void> {
    let body: TransactionSubmitted;
    try {
      body = JSON.parse(message.Body ?? '') as TransactionSubmitted;
    } catch {
      // Not acknowledged: after maxReceiveCount it lands in the dead-letter queue.
      this.logger.error({ messageId: message.MessageId }, 'message body is not valid JSON; leaving it for the dead-letter queue');
      return;
    }
    const receiptHandle = message.ReceiptHandle;
    try {
      await handler({
        body,
        ack: async () => {
          await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }));
        },
      });
    } catch (error) {
      this.logger.error(
        { err: error, messageId: message.MessageId, correlationId: body.correlationId },
        'handler failed; message will be redelivered after the visibility timeout',
      );
    }
  }

  private releaseSlotWaiters(): void {
    for (const resolve of this.slotWaiters.splice(0)) resolve();
  }
}
