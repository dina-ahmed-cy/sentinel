import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Decision, ImportReport } from '../../shared/contracts/transaction';
import type { DecisionStore } from '../../shared/ports';

/**
 * DynamoDB single-table store owned by the scorer service.
 * Partition key `pk`:
 *   TXN#<transactionId>  a scoring decision
 *   IMPORT#<importId>    a bulk import report
 */
export class DynamoDecisionStore implements DecisionStore {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async saveIfAbsent(decision: Decision): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { pk: `TXN#${decision.transactionId}`, kind: 'decision', ...decision },
          // Idempotency: SQS delivers at least once, so a redelivered message must not create a second decision.
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async getDecision(transactionId: string): Promise<Decision | undefined> {
    const result = await this.client.send(new GetCommand({ TableName: this.tableName, Key: { pk: `TXN#${transactionId}` } }));
    if (!result.Item) return undefined;
    const { pk: _pk, kind: _kind, ...decision } = result.Item;
    return decision as Decision;
  }

  async saveImportReport(report: ImportReport): Promise<void> {
    await this.client.send(
      new PutCommand({ TableName: this.tableName, Item: { pk: `IMPORT#${report.importId}`, kind: 'import', ...report } }),
    );
  }

  async getImportReport(importId: string): Promise<ImportReport | undefined> {
    const result = await this.client.send(new GetCommand({ TableName: this.tableName, Key: { pk: `IMPORT#${importId}` } }));
    if (!result.Item) return undefined;
    const { pk: _pk, kind: _kind, ...report } = result.Item;
    return report as ImportReport;
  }
}
