import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { ClassProvider, DynamicModule, Provider, ValueProvider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AwsReadinessProbe } from '../src/adapters/aws/aws-readiness';
import { DynamoDecisionStore } from '../src/adapters/aws/dynamo-decision-store';
import { S3ObjectStore } from '../src/adapters/aws/s3-object-store';
import { SqsQueueConsumer, SqsQueuePublisher } from '../src/adapters/aws/sqs-queue';
import { InternalQueueController } from '../src/adapters/local/internal-queue.controller';
import { ApiModule } from '../src/api/api.module';
import { AlertThrottle } from '../src/scorer/decisions/alert-throttle';
import { ScorerModule } from '../src/scorer/scorer.module';
import { loadConfigFromEnv } from '../src/shared/config/app-config';
import { ALERT_PUBLISHER, DECISION_STORE, OBJECT_STORE, QUEUE_CONSUMER, QUEUE_PUBLISHER, READINESS_PROBE } from '../src/shared/ports';
import { silentLogger } from './helpers';

/**
 * The composition roots decide which adapter implements each port. These tests
 * check the AWS wiring without calling AWS: the SDK clients are only created,
 * never used.
 */

const AWS_ENV = {
  ADAPTERS: 'aws',
  AWS_REGION: 'us-east-1',
  QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
  ALERT_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:alerts',
  TABLE_NAME: 'decisions',
  BUCKET_NAME: 'imports',
  CONFIG_PARAMETER_NAME: '/sentinel/config',
  API_KEY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:key',
  API_KEY: 'from-secrets-manager',
  LOG_LEVEL: 'silent',
  POOL_SIZE: '1',
};
const runtime = { commit: 'test', builtAt: 'test', instanceId: 'i-test', region: 'us-east-1', node: process.version };

function valueOf(module: DynamicModule, token: unknown): unknown {
  const provider = (module.providers ?? []).find((p: Provider) => typeof p === 'object' && 'provide' in p && p.provide === token) as ValueProvider | ClassProvider | undefined;
  return provider && 'useValue' in provider ? provider.useValue : undefined;
}

describe('AWS wiring of the scorer', () => {
  const module = ScorerModule.register({ config: loadConfigFromEnv('scorer', AWS_ENV), runtime, logger: silentLogger });

  it('uses the AWS adapter for every port', () => {
    assert.ok(valueOf(module, QUEUE_CONSUMER) instanceof SqsQueueConsumer);
    assert.ok(valueOf(module, DECISION_STORE) instanceof DynamoDecisionStore);
    assert.ok(valueOf(module, ALERT_PUBLISHER) instanceof AlertThrottle);
    assert.ok(valueOf(module, OBJECT_STORE) instanceof S3ObjectStore);
    assert.ok(valueOf(module, READINESS_PROBE) instanceof AwsReadinessProbe);
  });

  it('does not expose the local queue route', () => {
    assert.ok(!(module.controllers ?? []).includes(InternalQueueController));
  });

  it('resolves the whole dependency graph', async () => {
    const app = await NestFactory.createApplicationContext(module, { logger: false, preview: true, abortOnError: false });
    await app.close();
  });
});

describe('AWS wiring of the api', () => {
  const module = ApiModule.register({ config: loadConfigFromEnv('api', AWS_ENV), runtime, logger: silentLogger });

  it('publishes to SQS and checks only SQS for readiness', () => {
    assert.ok(valueOf(module, QUEUE_PUBLISHER) instanceof SqsQueuePublisher);
    assert.ok(valueOf(module, READINESS_PROBE) instanceof AwsReadinessProbe);
  });

  it('has no access to the scorer-owned data: no decision store, alerts or object store', () => {
    for (const token of [DECISION_STORE, ALERT_PUBLISHER, OBJECT_STORE, QUEUE_CONSUMER]) {
      assert.equal(valueOf(module, token), undefined);
    }
  });

  it('resolves the whole dependency graph', async () => {
    const app = await NestFactory.createApplicationContext(module, { logger: false, preview: true, abortOnError: false });
    await app.close();
  });
});
