import { DynamicModule, Module, type Provider, type Type } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AwsReadinessProbe } from '../adapters/aws/aws-readiness';
import { DynamoDecisionStore } from '../adapters/aws/dynamo-decision-store';
import { S3ObjectStore } from '../adapters/aws/s3-object-store';
import { SnsAlertPublisher } from '../adapters/aws/sns-alert-publisher';
import { SqsQueueConsumer } from '../adapters/aws/sqs-queue';
import { FsObjectStore } from '../adapters/local/fs-object-store';
import { LogAlertPublisher } from '../adapters/local/log-alert-publisher';
import { MemoryDecisionStore } from '../adapters/local/memory-decision-store';
import { InternalQueueController } from '../adapters/local/internal-queue.controller';
import { InMemoryQueue } from '../adapters/local/memory-queue';
import { APP_CONFIG, type AppConfig } from '../shared/config/app-config';
import { HealthController } from '../shared/health/health.controller';
import { ApiKeyGuard } from '../shared/http/api-key.guard';
import { LOGGER, type Logger } from '../shared/logging/logger';
import { ALERT_PUBLISHER, DECISION_STORE, OBJECT_STORE, QUEUE_CONSUMER, READINESS_PROBE } from '../shared/ports';
import { EventLoopMonitor } from '../shared/runtime/event-loop-monitor';
import { RUNTIME_INFO, type RuntimeInfo } from '../shared/runtime/runtime-info';
import { TransactionConsumer } from './consumer/transaction-consumer.service';
import { AlertThrottle } from './decisions/alert-throttle';
import { DecisionService } from './decisions/decision.service';
import {
  DecisionsController,
  ImportsController,
  MetricsController,
  ScoreController,
} from './http/scorer.controllers';
import { ImportService } from './imports/import.service';
import { ScoringService } from './scoring/scoring.service';

export interface ScorerModuleOptions {
  config: AppConfig;
  runtime: RuntimeInfo;
  logger: Logger;
}

/**
 * Composition root of the scorer service. This is the only place that decides
 * which adapter implements each port: local (no AWS) or aws.
 */
function adapterProviders(config: AppConfig, logger: Logger): Provider[] {
  if (config.adapters === 'local') {
    const queue = new InMemoryQueue(logger);
    return [
      { provide: InMemoryQueue, useValue: queue },
      { provide: QUEUE_CONSUMER, useValue: queue },
      { provide: DECISION_STORE, useValue: new MemoryDecisionStore() },
      { provide: ALERT_PUBLISHER, useValue: new AlertThrottle(new LogAlertPublisher(logger), config.alertsPerMinute, logger) },
      { provide: OBJECT_STORE, useValue: new FsObjectStore(config.localDataDir) },
      { provide: READINESS_PROBE, useValue: { check: async () => ({ queue: 'up', store: 'up' }) } },
    ];
  }

  const { region } = config.aws;
  const sqs = new SQSClient({ region });
  const dynamo = new DynamoDBClient({ region });
  return [
    { provide: QUEUE_CONSUMER, useValue: new SqsQueueConsumer(sqs, config.aws.queueUrl, logger) },
    { provide: DECISION_STORE, useValue: new DynamoDecisionStore(DynamoDBDocumentClient.from(dynamo), config.aws.tableName) },
    {
      provide: ALERT_PUBLISHER,
      useValue: new AlertThrottle(new SnsAlertPublisher(new SNSClient({ region }), config.aws.alertTopicArn), config.alertsPerMinute, logger),
    },
    { provide: OBJECT_STORE, useValue: new S3ObjectStore(new S3Client({ region }), config.aws.bucketName) },
    { provide: READINESS_PROBE, useValue: new AwsReadinessProbe(sqs, config.aws.queueUrl, dynamo, config.aws.tableName) },
  ];
}

@Module({})
export class ScorerModule {
  static register({ config, runtime, logger }: ScorerModuleOptions): DynamicModule {
    const controllers: Type[] = [HealthController, ScoreController, DecisionsController, ImportsController, MetricsController];
    if (config.adapters === 'local') controllers.push(InternalQueueController);

    return {
      module: ScorerModule,
      controllers,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: RUNTIME_INFO, useValue: runtime },
        { provide: LOGGER, useValue: logger },
        { provide: EventLoopMonitor, useValue: new EventLoopMonitor() },
        ...adapterProviders(config, logger),
        ApiKeyGuard,
        ScoringService,
        DecisionService,
        TransactionConsumer,
        ImportService,
      ],
    };
  }
}
