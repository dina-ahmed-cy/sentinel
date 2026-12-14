import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { CloudWatchClient, ListMetricsCommand } from '@aws-sdk/client-cloudwatch';
import { CreateTableCommand, DynamoDBClient, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { CreateSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CreateTopicCommand, SNSClient, SubscribeCommand } from '@aws-sdk/client-sns';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AwsReadinessProbe } from '../../src/adapters/aws/aws-readiness';
import { CloudWatchHeartbeat } from '../../src/adapters/aws/cloudwatch-heartbeat';
import { DynamoDecisionStore } from '../../src/adapters/aws/dynamo-decision-store';
import { applyRemoteConfig } from '../../src/adapters/aws/remote-config';
import { S3ObjectStore } from '../../src/adapters/aws/s3-object-store';
import { SnsAlertPublisher } from '../../src/adapters/aws/sns-alert-publisher';
import { SqsQueueConsumer, SqsQueuePublisher } from '../../src/adapters/aws/sqs-queue';
import { TransactionConsumer } from '../../src/scorer/consumer/transaction-consumer.service';
import { DecisionService } from '../../src/scorer/decisions/decision.service';
import { ImportService } from '../../src/scorer/imports/import.service';
import { ScoringService } from '../../src/scorer/scoring/scoring.service';
import { loadConfigFromEnv } from '../../src/shared/config/app-config';
import type { Decision, TransactionSubmitted } from '../../src/shared/contracts/transaction';
import { riskyTx, silentLogger, testConfig, tx } from '../helpers';

/**
 * Integration tests: the AWS adapters against real AWS APIs emulated by
 * LocalStack (docker-compose.yml). Start it with `docker compose up -d`, then
 * run `npm run test:integration`. LOCALSTACK_URL defaults to http://localhost:4566.
 *
 * Every run creates its own queues, table, bucket, topic, parameter and secret
 * (names end with a run id), so runs do not interfere with each other.
 */

const ENDPOINT = process.env.LOCALSTACK_URL ?? 'http://localhost:4566';
const REGION = 'us-east-1';
// LocalStack accepts any credentials. The SDK also reads these for clients that
// the application creates itself (applyRemoteConfig), together with AWS_ENDPOINT_URL.
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';
process.env.AWS_REGION = REGION;
process.env.AWS_ENDPOINT_URL = ENDPOINT;

const common = { region: REGION, endpoint: ENDPOINT, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } };
const sqs = new SQSClient(common);
const dynamo = new DynamoDBClient(common);
const documents = DynamoDBDocumentClient.from(dynamo);
const s3 = new S3Client({ ...common, forcePathStyle: true });
const sns = new SNSClient(common);
const ssm = new SSMClient(common);
const secrets = new SecretsManagerClient(common);
const cloudwatch = new CloudWatchClient(common);

const run = `it${Date.now()}`;
const names = {
  queue: `sentinel-transactions-${run}`,
  redriveQueue: `sentinel-redrive-${run}`,
  deadLetterQueue: `sentinel-dlq-${run}`,
  alertSink: `sentinel-alert-sink-${run}`,
  table: `sentinel-decisions-${run}`,
  bucket: `sentinel-imports-${run}`,
  topic: `sentinel-alerts-${run}`,
  parameter: `/sentinel/${run}/config`,
  secret: `sentinel-${run}-api-key`,
};
const urls = { queue: '', redriveQueue: '', deadLetterQueue: '', alertSink: '' };
let topicArn = '';
let secretArn = '';

const CSV_HEADER = 'transactionId,cardRef,amount,currency,merchantCategory,country,homeCountry,channel,occurredAt';
const csv = [
  CSV_HEADER,
  ...Array.from({ length: 300 }, (_, i) =>
    i % 3 === 0
      ? `csv-${i},card-${i},7200,USD,7995,AE,EG,online,2026-12-14T02:10:00Z`
      : `csv-${i},card-${i},40,EGP,5411,EG,EG,card_present,2026-12-14T10:00:00Z`,
  ),
].join('\n') + '\n';

const scorerConfig = testConfig('scorer', { SCORING_MODE: 'inline', MODEL_PASSES: '20' });
const scoring = new ScoringService(scorerConfig);

function event(transaction = tx(), correlationId = `corr-${transaction.transactionId}`): TransactionSubmitted {
  return { type: 'TransactionSubmitted', version: 1, correlationId, source: 'live', submittedAt: new Date().toISOString(), transaction };
}

async function queueArn(url: string): Promise<string> {
  const result = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['QueueArn'] }));
  return result.Attributes?.QueueArn ?? '';
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Reads one message from the SNS -> SQS alert sink and deletes it. */
async function nextAlert(): Promise<Record<string, unknown> | undefined> {
  const result = await sqs.send(new ReceiveMessageCommand({ QueueUrl: urls.alertSink, MaxNumberOfMessages: 1, WaitTimeSeconds: 1 }));
  const message = result.Messages?.[0];
  if (!message) return undefined;
  await sqs.send(new DeleteMessageCommand({ QueueUrl: urls.alertSink, ReceiptHandle: message.ReceiptHandle }));
  return JSON.parse(message.Body ?? '{}') as Record<string, unknown>;
}

/** Waits until LocalStack answers and reports the services this test needs. */
async function waitForLocalStack(): Promise<void> {
  const needed = ['sqs', 'sns', 'dynamodb', 's3', 'ssm', 'secretsmanager', 'cloudwatch'];
  const deadline = Date.now() + 90_000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${ENDPOINT}/_localstack/health`, { signal: AbortSignal.timeout(2000) });
      const health = (await res.json()) as { services?: Record<string, string> };
      const missing = needed.filter((s) => !['available', 'running'].includes(health.services?.[s] ?? ''));
      if (missing.length === 0) return;
      last = `services not ready: ${missing.join(', ')}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`LocalStack is not ready at ${ENDPOINT} (${last}). Start it with: docker compose up -d`);
}

before(async () => {
  await waitForLocalStack();

  // SQS: a work queue, a queue with a dead-letter queue after 3 receives, and a sink for SNS alerts.
  urls.queue = (await sqs.send(new CreateQueueCommand({ QueueName: names.queue }))).QueueUrl ?? '';
  urls.deadLetterQueue = (await sqs.send(new CreateQueueCommand({ QueueName: names.deadLetterQueue }))).QueueUrl ?? '';
  urls.redriveQueue =
    (
      await sqs.send(
        new CreateQueueCommand({
          QueueName: names.redriveQueue,
          Attributes: {
            VisibilityTimeout: '1',
            RedrivePolicy: JSON.stringify({ deadLetterTargetArn: await queueArn(urls.deadLetterQueue), maxReceiveCount: '3' }),
          },
        }),
      )
    ).QueueUrl ?? '';
  urls.alertSink = (await sqs.send(new CreateQueueCommand({ QueueName: names.alertSink }))).QueueUrl ?? '';

  // DynamoDB: same key schema as the template.
  await dynamo.send(
    new CreateTableCommand({
      TableName: names.table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    }),
  );
  await waitUntilTableExists({ client: dynamo, maxWaitTime: 60 }, { TableName: names.table });

  // S3: a bucket with one CSV file.
  await s3.send(new CreateBucketCommand({ Bucket: names.bucket }));
  await s3.send(new PutObjectCommand({ Bucket: names.bucket, Key: 'imports/sample.csv', Body: csv }));

  // SNS: the alerts topic, delivered raw to the sink queue so the test can read it.
  topicArn = (await sns.send(new CreateTopicCommand({ Name: names.topic }))).TopicArn ?? '';
  await sns.send(
    new SubscribeCommand({ TopicArn: topicArn, Protocol: 'sqs', Endpoint: await queueArn(urls.alertSink), Attributes: { RawMessageDelivery: 'true' } }),
  );

  // SSM and Secrets Manager: remote configuration.
  await ssm.send(
    new PutParameterCommand({ Name: names.parameter, Type: 'String', Value: JSON.stringify({ reviewThreshold: 35, blockThreshold: 75, alertsPerMinute: 9 }) }),
  );
  secretArn = (await secrets.send(new CreateSecretCommand({ Name: names.secret, SecretString: 'integration-key' }))).ARN ?? '';
});

after(async () => {
  await scoring.onModuleDestroy();
  for (const client of [sqs, dynamo, s3, sns, ssm, secrets, cloudwatch]) client.destroy();
});

describe('SQS (LocalStack)', () => {
  it('delivers a published event to the consumer and deletes it after ack', async () => {
    await new SqsQueuePublisher(sqs, urls.queue).publish(event(tx({ transactionId: 'sqs-1' })));
    const consumer = new SqsQueueConsumer(sqs, urls.queue, silentLogger);
    const received: string[] = [];
    consumer.start(async (message) => {
      received.push(message.body.transaction.transactionId);
      await message.ack();
    }, 2);
    await until('the event', async () => (received.length > 0 ? true : undefined));
    await consumer.stop();
    assert.deepEqual(received, ['sqs-1']);

    const attributes = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: urls.queue, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] }),
    );
    assert.equal(attributes.Attributes?.ApproximateNumberOfMessages, '0');
    assert.equal(attributes.Attributes?.ApproximateNumberOfMessagesNotVisible, '0');
  });

  it('moves a message that cannot be processed to the dead-letter queue after 3 receives', async () => {
    await sqs.send(new SendMessageCommand({ QueueUrl: urls.redriveQueue, MessageBody: '{not json' }));
    const consumer = new SqsQueueConsumer(sqs, urls.redriveQueue, silentLogger);
    let handled = 0;
    consumer.start(async () => void handled++, 1);
    try {
      const dead = await until(
        'the message in the dead-letter queue',
        async () => {
          const result = await sqs.send(new ReceiveMessageCommand({ QueueUrl: urls.deadLetterQueue, MaxNumberOfMessages: 1, WaitTimeSeconds: 1 }));
          return result.Messages?.[0];
        },
        30_000,
      );
      assert.equal(dead.Body, '{not json');
      assert.equal(handled, 0, 'the handler never sees a body that is not JSON');
    } finally {
      await consumer.stop();
    }
  });
});

describe('DynamoDB (LocalStack)', () => {
  const store = new DynamoDecisionStore(documents, names.table);
  const decision: Decision = {
    transactionId: 'ddb-1', cardRef: 'card-1', correlationId: 'corr-ddb-1', score: 81.2, ruleScore: 60, modelScore: 21.2,
    verdict: 'block', reasons: ['foreign_country'], scoredAt: '2026-12-14T10:00:00.000Z',
  };

  it('stores a decision once: the conditional write rejects the duplicate', async () => {
    assert.equal(await store.saveIfAbsent(decision), true);
    assert.equal(await store.saveIfAbsent({ ...decision, score: 1 }), false);
    assert.deepEqual(await store.getDecision('ddb-1'), decision);
    assert.equal(await store.getDecision('missing'), undefined);
  });
});

describe('S3 (LocalStack)', () => {
  const objects = new S3ObjectStore(s3, names.bucket);

  it('reads an object whole and as a stream', async () => {
    assert.equal((await objects.readAll('imports/sample.csv')).toString('utf8'), csv);
    let streamed = '';
    for await (const chunk of await objects.openStream('imports/sample.csv')) streamed += chunk;
    assert.equal(streamed, csv);
  });

  it('runs the import in buffer and stream modes with the same result, and stores the report in DynamoDB', async () => {
    const store = new DynamoDecisionStore(documents, names.table);
    const imports = new ImportService(objects, store, scorerConfig);
    const buffered = await imports.run('imports/sample.csv', 'buffer');
    const streamed = await imports.run('imports/sample.csv', 'stream');
    assert.equal(streamed.rows, 300);
    assert.deepEqual(streamed.verdicts, buffered.verdicts);
    assert.deepEqual(await store.getImportReport(streamed.importId), streamed);
  });
});

describe('SNS (LocalStack)', () => {
  it('publishes the alert to the topic, and a subscriber receives it', async () => {
    const decision: Decision = {
      transactionId: 'sns-1', cardRef: 'card-1', correlationId: 'corr-sns-1', score: 90, ruleScore: 60, modelScore: 30,
      verdict: 'block', reasons: ['amount_over_5000'], scoredAt: '2026-12-14T10:00:00.000Z',
    };
    await new SnsAlertPublisher(sns, topicArn).publishHighRisk(decision);
    const alert = await until('the alert in the subscriber queue', nextAlert);
    assert.equal(alert.transactionId, 'sns-1');
    assert.equal(alert.verdict, 'block');
  });
});

describe('SSM Parameter Store and Secrets Manager (LocalStack)', () => {
  it('loads thresholds from SSM and the API key from Secrets Manager', async () => {
    const config = loadConfigFromEnv('scorer', {
      ADAPTERS: 'aws',
      AWS_REGION: REGION,
      QUEUE_URL: urls.queue,
      ALERT_TOPIC_ARN: topicArn,
      TABLE_NAME: names.table,
      BUCKET_NAME: names.bucket,
      CONFIG_PARAMETER_NAME: names.parameter,
      API_KEY_SECRET_ARN: secretArn,
      LOG_LEVEL: 'silent',
      POOL_SIZE: '1',
    });
    const merged = await applyRemoteConfig(config);
    assert.equal(merged.apiKey, 'integration-key');
    assert.deepEqual(merged.thresholds, { review: 35, block: 75 });
    assert.equal(merged.alertsPerMinute, 9);
  });
});

describe('readiness and heartbeat (LocalStack)', () => {
  it('reports SQS and DynamoDB up when they exist, and down when the table is missing', async () => {
    assert.deepEqual(await new AwsReadinessProbe(sqs, urls.queue, dynamo, names.table).check(), { sqs: 'up', dynamodb: 'up' });
    assert.deepEqual(await new AwsReadinessProbe(sqs, urls.queue, dynamo, `${names.table}-missing`).check(), { sqs: 'up', dynamodb: 'down' });
  });

  it('publishes the HealthyServices metric to CloudWatch', async () => {
    const namespace = `SentinelIntegration/${run}`;
    await new CloudWatchHeartbeat(cloudwatch, namespace, 'integration').publish(2);
    const metric = await until('the metric', async () => {
      const result = await cloudwatch.send(new ListMetricsCommand({ Namespace: namespace }));
      return result.Metrics?.find((m) => m.MetricName === 'HealthyServices');
    });
    assert.deepEqual(metric.Dimensions, [{ Name: 'StackName', Value: 'integration' }]);
  });
});

describe('scorer flow over SQS, DynamoDB and SNS (LocalStack)', () => {
  it('scores events from the queue, stores the decisions and alerts only for block', async () => {
    const queue = new SqsQueueConsumer(sqs, urls.queue, silentLogger);
    const store = new DynamoDecisionStore(documents, names.table);
    const decisions = new DecisionService(scoring, store, new SnsAlertPublisher(sns, topicArn), silentLogger);
    const consumer = new TransactionConsumer(queue, decisions, scorerConfig, silentLogger);
    consumer.onApplicationBootstrap();
    try {
      const publisher = new SqsQueuePublisher(sqs, urls.queue);
      await publisher.publish(event(tx({ transactionId: 'flow-low' })));
      await publisher.publish(event(riskyTx({ transactionId: 'flow-high' })));
      // A redelivered copy of the same event must not create a second decision or a second alert.
      await publisher.publish(event(riskyTx({ transactionId: 'flow-high' })));

      const low = await until('the low-risk decision', () => store.getDecision('flow-low'));
      const high = await until('the high-risk decision', () => store.getDecision('flow-high'));
      assert.equal(low.verdict, 'approve');
      assert.equal(high.verdict, 'block');
      assert.equal(high.correlationId, 'corr-flow-high');

      const alert = await until('the block alert', nextAlert);
      assert.equal(alert.transactionId, 'flow-high');
      await until('the duplicate to be processed', async () => (decisions.duplicates >= 1 ? true : undefined));
      assert.equal(await nextAlert(), undefined, 'no second alert for the duplicate');
    } finally {
      await consumer.onApplicationShutdown();
    }
  });
});
