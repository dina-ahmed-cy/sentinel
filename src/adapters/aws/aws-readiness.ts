import { DescribeTableCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { ReadinessProbe } from '../../shared/ports';

/** Readiness: can this service reach the AWS resources it depends on? */
export class AwsReadinessProbe implements ReadinessProbe {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
    private readonly dynamo?: DynamoDBClient,
    private readonly tableName?: string,
  ) {}

  async check(): Promise<Record<string, 'up' | 'down'>> {
    const checks: Array<Promise<[string, 'up' | 'down']>> = [
      this.sqs
        .send(new GetQueueAttributesCommand({ QueueUrl: this.queueUrl, AttributeNames: ['QueueArn'] }))
        .then(() => ['sqs', 'up'] as [string, 'up'], () => ['sqs', 'down'] as [string, 'down']),
    ];
    if (this.dynamo && this.tableName) {
      checks.push(
        this.dynamo
          .send(new DescribeTableCommand({ TableName: this.tableName }))
          .then(() => ['dynamodb', 'up'] as [string, 'up'], () => ['dynamodb', 'down'] as [string, 'down']),
      );
    }
    return Object.fromEntries(await Promise.all(checks));
  }
}
