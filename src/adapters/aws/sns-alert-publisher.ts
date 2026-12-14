import { PublishCommand, type SNSClient } from '@aws-sdk/client-sns';
import type { Decision } from '../../shared/contracts/transaction';
import type { AlertPublisher } from '../../shared/ports';

/** Publishes high-risk decisions to the SNS alerts topic (email subscription in the template). */
export class SnsAlertPublisher implements AlertPublisher {
  constructor(
    private readonly client: SNSClient,
    private readonly topicArn: string,
  ) {}

  async publishHighRisk(decision: Decision): Promise<void> {
    await this.client.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Subject: `Sentinel: ${decision.verdict} transaction ${decision.transactionId}`.slice(0, 100),
        Message: JSON.stringify(
          {
            transactionId: decision.transactionId,
            verdict: decision.verdict,
            score: decision.score,
            reasons: decision.reasons,
            correlationId: decision.correlationId,
            scoredAt: decision.scoredAt,
          },
          null,
          2,
        ),
        MessageAttributes: {
          verdict: { DataType: 'String', StringValue: decision.verdict },
        },
      }),
    );
  }
}
