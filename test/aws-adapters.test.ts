import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { beforeEach, describe, it } from 'node:test';
import { ConditionalCheckFailedException, DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { PutMetricDataCommand, CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { AwsReadinessProbe } from '../src/adapters/aws/aws-readiness';
import { CloudWatchHeartbeat } from '../src/adapters/aws/cloudwatch-heartbeat';
import { DynamoDecisionStore } from '../src/adapters/aws/dynamo-decision-store';
import { applyRemoteConfig } from '../src/adapters/aws/remote-config';
import { S3ObjectStore } from '../src/adapters/aws/s3-object-store';
import { SnsAlertPublisher } from '../src/adapters/aws/sns-alert-publisher';
import { SqsQueueConsumer, SqsQueuePublisher } from '../src/adapters/aws/sqs-queue';
import { loadConfigFromEnv } from '../src/shared/config/app-config';
import type { Decision, TransactionSubmitted } from '../src/shared/contracts/transaction';
import { silentLogger, tx } from './helpers';

/**
 * The AWS adapters are tested against mocked SDK clients (aws-sdk-client-mock):
 * these tests check the exact requests each adapter sends and how it handles
 * AWS responses. They do not call AWS. The deployed smoke run
 * (scripts/smoke-aws.mjs) is the test against real AWS.
 */

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/sentinel-transactions';
const event: TransactionSubmitted = {
  type: 'TransactionSubmitted', version: 1, correlationId: 'corr-1', source: 'live', submittedAt: '2026-12-14T10:00:00Z', transaction: tx(),
};
const decision: Decision = {
  transactionId: 't-1', cardRef: 'card-1', correlationId: 'corr-1', score: 82.9, ruleScore: 60, modelScore: 22.9, verdict: 'block', reasons: ['foreign_country'], scoredAt: '2026-12-14T10:00:01Z',
};

describe('SqsQueuePublisher', () => {
  const sqs = mockClient(SQSClient);
  beforeEach(() => sqs.reset());

  it('sends the event as JSON with the correlation id as a message attribute', async () => {
    sqs.on(SendMessageCommand).resolves({ MessageId: 'm-1' });
    await new SqsQueuePublisher(new SQSClient({ region: 'us-east-1' }), QUEUE_URL).publish(event);
    const input = sqs.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.equal(input.QueueUrl, QUEUE_URL);
    assert.deepEqual(JSON.parse(input.MessageBody ?? ''), event);
    assert.equal(input.MessageAttributes?.correlationId.StringValue, 'corr-1');
  });
});

describe('SqsQueueConsumer', () => {
  const sqs = mockClient(SQSClient);
  beforeEach(() => sqs.reset());

  it('long-polls, deletes acknowledged messages and leaves failed ones on the queue', async () => {
    sqs
      .on(ReceiveMessageCommand)
      .resolvesOnce({
        Messages: [
          { MessageId: 'ok', ReceiptHandle: 'rh-ok', Body: JSON.stringify(event) },
          { MessageId: 'fail', ReceiptHandle: 'rh-fail', Body: JSON.stringify({ ...event, correlationId: 'boom' }) },
          { MessageId: 'junk', ReceiptHandle: 'rh-junk', Body: 'not json' },
        ],
      })
      .resolves({ Messages: [] });
    sqs.on(DeleteMessageCommand).resolves({});

    const consumer = new SqsQueueConsumer(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, silentLogger);
    const handled: string[] = [];
    consumer.start(async (message) => {
      handled.push(message.body.correlationId);
      if (message.body.correlationId === 'boom') throw new Error('handler failed');
      await message.ack();
    }, 5);
    await new Promise((r) => setTimeout(r, 100));
    await consumer.stop();

    const receive = sqs.commandCalls(ReceiveMessageCommand)[0].args[0].input;
    assert.equal(receive.WaitTimeSeconds, 20);
    assert.equal(receive.MaxNumberOfMessages, 5);
    assert.deepEqual(handled.sort(), ['boom', 'corr-1']);
    const deleted = sqs.commandCalls(DeleteMessageCommand).map((c) => c.args[0].input.ReceiptHandle);
    assert.deepEqual(deleted, ['rh-ok'], 'only the acknowledged message is deleted');
  });

  it('never asks for more messages than it has free slots', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    sqs.on(ReceiveMessageCommand).resolves({ Messages: [{ MessageId: 'a', ReceiptHandle: 'a', Body: JSON.stringify(event) }, { MessageId: 'b', ReceiptHandle: 'b', Body: JSON.stringify(event) }] });
    const consumer = new SqsQueueConsumer(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, silentLogger);
    consumer.start(async () => gate, 2);
    await new Promise((r) => setTimeout(r, 50));
    // Both slots are busy, so no second receive may be issued.
    assert.equal(sqs.commandCalls(ReceiveMessageCommand).length, 1);
    release();
    await consumer.stop();
  });
});

describe('DynamoDecisionStore', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const store = () => new DynamoDecisionStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })), 'decisions');
  beforeEach(() => ddb.reset());

  it('writes with a condition so a transaction is stored only once', async () => {
    ddb.on(PutCommand).resolves({});
    assert.equal(await store().saveIfAbsent(decision), true);
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    assert.equal(input.TableName, 'decisions');
    assert.equal(input.ConditionExpression, 'attribute_not_exists(pk)');
    assert.equal(input.Item?.pk, 'TXN#t-1');
  });

  it('returns false when the condition fails (duplicate delivery)', async () => {
    ddb.on(PutCommand).rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    assert.equal(await store().saveIfAbsent(decision), false);
  });

  it('rethrows other errors', async () => {
    ddb.on(PutCommand).rejects(new Error('throttled'));
    await assert.rejects(store().saveIfAbsent(decision), /throttled/);
  });

  it('reads a decision back without the key attributes', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'TXN#t-1', kind: 'decision', ...decision } });
    assert.deepEqual(await store().getDecision('t-1'), decision);
  });
});

describe('SnsAlertPublisher', () => {
  it('publishes the decision to the alerts topic', async () => {
    const sns = mockClient(SNSClient);
    sns.on(PublishCommand).resolves({ MessageId: 'x' });
    await new SnsAlertPublisher(new SNSClient({ region: 'us-east-1' }), 'arn:aws:sns:us-east-1:1:alerts').publishHighRisk(decision);
    const input = sns.commandCalls(PublishCommand)[0].args[0].input;
    assert.equal(input.TopicArn, 'arn:aws:sns:us-east-1:1:alerts');
    assert.equal(JSON.parse(input.Message ?? '').verdict, 'block');
    assert.ok((input.Subject ?? '').length <= 100);
    sns.restore();
  });
});

describe('S3ObjectStore', () => {
  it('returns the object body as a stream', async () => {
    const s3 = mockClient(S3Client);
    s3.on(GetObjectCommand).resolves({ Body: Readable.from([Buffer.from('a,b\n1,2\n')]) as never });
    const stream = await new S3ObjectStore(new S3Client({ region: 'us-east-1' }), 'bucket').openStream('k.csv');
    let text = '';
    for await (const chunk of stream) text += chunk;
    assert.equal(text, 'a,b\n1,2\n');
    assert.equal(s3.commandCalls(GetObjectCommand)[0].args[0].input.Bucket, 'bucket');
    s3.restore();
  });
});

describe('remote configuration', () => {
  it('takes thresholds from SSM and the API key from Secrets Manager', async () => {
    const ssm = mockClient(SSMClient);
    const secrets = mockClient(SecretsManagerClient);
    ssm.on(GetParameterCommand).resolves({ Parameter: { Value: JSON.stringify({ reviewThreshold: 45, blockThreshold: 75, alertsPerMinute: 3 }) } });
    secrets.on(GetSecretValueCommand).resolves({ SecretString: 'generated-key' });
    const base = loadConfigFromEnv('api', {
      ADAPTERS: 'aws', AWS_REGION: 'us-east-1', QUEUE_URL: QUEUE_URL, CONFIG_PARAMETER_NAME: '/sentinel/config', API_KEY_SECRET_ARN: 'arn:secret',
    });
    const merged = await applyRemoteConfig(base);
    assert.equal(merged.apiKey, 'generated-key');
    assert.deepEqual(merged.thresholds, { review: 45, block: 75 });
    assert.equal(merged.alertsPerMinute, 3);
    assert.equal(ssm.commandCalls(GetParameterCommand)[0].args[0].input.Name, '/sentinel/config');
    ssm.restore();
    secrets.restore();
  });
});

describe('CloudWatchHeartbeat', () => {
  it('publishes HealthyServices with the stack name dimension', async () => {
    const cw = mockClient(CloudWatchClient);
    cw.on(PutMetricDataCommand).resolves({});
    await new CloudWatchHeartbeat(new CloudWatchClient({ region: 'us-east-1' }), 'SentinelLite', 'sentinel').publish(2);
    const input = cw.commandCalls(PutMetricDataCommand)[0].args[0].input;
    assert.equal(input.Namespace, 'SentinelLite');
    assert.deepEqual(input.MetricData?.[0].Dimensions, [{ Name: 'StackName', Value: 'sentinel' }]);
    assert.equal(input.MetricData?.[0].Value, 2);
    cw.restore();
  });
});

describe('DynamoDecisionStore import reports', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const store = () => new DynamoDecisionStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })), 'decisions');
  beforeEach(() => ddb.reset());
  const report = {
    importId: 'imp-1', objectKey: 'imports/a.csv', mode: 'stream' as const, rows: 2, invalidRows: 0,
    verdicts: { approve: 2, review: 0, block: 0 }, topFlagged: [], startedAt: 'a', finishedAt: 'b', durationMs: 1,
  };

  it('stores a report under its own key prefix and reads it back without the key attributes', async () => {
    ddb.on(PutCommand).resolves({});
    await store().saveImportReport(report);
    const put = ddb.commandCalls(PutCommand)[0].args[0].input;
    assert.equal(put.Item?.pk, 'IMPORT#imp-1');
    assert.equal(put.Item?.kind, 'import');

    ddb.on(GetCommand).resolves({ Item: { ...put.Item } });
    assert.deepEqual(await store().getImportReport('imp-1'), report);
  });

  it('returns undefined for an unknown import', async () => {
    ddb.on(GetCommand).resolves({});
    assert.equal(await store().getImportReport('missing'), undefined);
  });
});

describe('S3ObjectStore whole-object read', () => {
  const s3 = mockClient(S3Client);
  beforeEach(() => s3.reset());

  it('returns the whole object as a buffer', async () => {
    s3.on(GetObjectCommand).resolves({ Body: { transformToByteArray: async () => new TextEncoder().encode('a,b\n') } as never });
    const content = await new S3ObjectStore(new S3Client({ region: 'us-east-1' }), 'bucket').readAll('k.csv');
    assert.equal(content.toString('utf8'), 'a,b\n');
    assert.equal(s3.commandCalls(GetObjectCommand)[0].args[0].input.Bucket, 'bucket');
  });

  it('fails clearly when the object has no body', async () => {
    s3.on(GetObjectCommand).resolves({});
    await assert.rejects(new S3ObjectStore(new S3Client({ region: 'us-east-1' }), 'bucket').readAll('k.csv'), /has no body/);
  });
});

describe('SqsQueueConsumer failure handling', () => {
  const sqs = mockClient(SQSClient);
  beforeEach(() => sqs.reset());

  it('keeps polling after a failed receive', async () => {
    sqs
      .on(ReceiveMessageCommand)
      .rejectsOnce(new Error('throttled'))
      .resolvesOnce({ Messages: [{ MessageId: 'm', ReceiptHandle: 'rh', Body: JSON.stringify(event) }] })
      .resolves({ Messages: [] });
    sqs.on(DeleteMessageCommand).resolves({});
    const consumer = new SqsQueueConsumer(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, silentLogger);
    const handled: string[] = [];
    consumer.start(async (message) => {
      handled.push(message.body.correlationId);
      await message.ack();
    }, 1);
    await new Promise((r) => setTimeout(r, 1300)); // the retry waits 1 s
    await consumer.stop();
    assert.deepEqual(handled, ['corr-1']);
    assert.equal(sqs.commandCalls(DeleteMessageCommand).length, 1);
  });

  it('leaves a message that is not JSON on the queue for the dead-letter queue', async () => {
    sqs.on(ReceiveMessageCommand).resolvesOnce({ Messages: [{ MessageId: 'bad', ReceiptHandle: 'rh-bad', Body: '{not json' }] }).resolves({ Messages: [] });
    const consumer = new SqsQueueConsumer(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, silentLogger);
    let called = false;
    consumer.start(async () => void (called = true), 1);
    await new Promise((r) => setTimeout(r, 50));
    await consumer.stop();
    assert.equal(called, false);
    assert.equal(sqs.commandCalls(DeleteMessageCommand).length, 0);
  });

  it('waits for in-flight messages before stop() returns', async () => {
    sqs.on(ReceiveMessageCommand).resolvesOnce({ Messages: [{ MessageId: 'm', ReceiptHandle: 'rh', Body: JSON.stringify(event) }] }).resolves({ Messages: [] });
    sqs.on(DeleteMessageCommand).resolves({});
    const consumer = new SqsQueueConsumer(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, silentLogger);
    let finished = false;
    consumer.start(async (message) => {
      await new Promise((r) => setTimeout(r, 150));
      await message.ack();
      finished = true;
    }, 1);
    await new Promise((r) => setTimeout(r, 30));
    await consumer.stop();
    assert.equal(finished, true, 'stop() returned before the handler finished');
  });
});

describe('AwsReadinessProbe', () => {
  const sqs = mockClient(SQSClient);
  const ddb = mockClient(DynamoDBClient);
  beforeEach(() => {
    sqs.reset();
    ddb.reset();
  });

  it('checks SQS and DynamoDB for the scorer and reports each one', async () => {
    sqs.on(GetQueueAttributesCommand).resolves({ Attributes: { QueueArn: 'arn' } });
    ddb.on(DescribeTableCommand).rejects(new Error('AccessDenied'));
    const probe = new AwsReadinessProbe(new SQSClient({ region: 'us-east-1' }), QUEUE_URL, new DynamoDBClient({ region: 'us-east-1' }), 'decisions');
    assert.deepEqual(await probe.check(), { sqs: 'up', dynamodb: 'down' });
    assert.equal(ddb.commandCalls(DescribeTableCommand)[0].args[0].input.TableName, 'decisions');
  });

  it('checks only SQS for the api', async () => {
    sqs.on(GetQueueAttributesCommand).rejects(new Error('timeout'));
    const probe = new AwsReadinessProbe(new SQSClient({ region: 'us-east-1' }), QUEUE_URL);
    assert.deepEqual(await probe.check(), { sqs: 'down' });
    assert.equal(ddb.commandCalls(DescribeTableCommand).length, 0);
  });
});
