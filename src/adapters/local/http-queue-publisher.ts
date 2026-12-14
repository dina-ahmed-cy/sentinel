import type { TransactionSubmitted } from '../../shared/contracts/transaction';
import type { QueuePublisher } from '../../shared/ports';

/**
 * Local publisher for the api service: sends the event to the in-memory queue
 * hosted by the scorer (POST /internal/queue/messages). Only wired when
 * ADAPTERS=local; in AWS the api publishes to SQS instead.
 */
export class HttpQueuePublisher implements QueuePublisher {
  constructor(
    private readonly scorerUrl: string,
    private readonly apiKey: string,
  ) {}

  async publish(message: TransactionSubmitted): Promise<void> {
    const response = await fetch(`${this.scorerUrl}/internal/queue/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`local queue rejected the message: HTTP ${response.status}`);
    }
  }
}
