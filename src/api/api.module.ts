import { DynamicModule, Module, type Provider } from '@nestjs/common';
import { SQSClient } from '@aws-sdk/client-sqs';
import { AwsReadinessProbe } from '../adapters/aws/aws-readiness';
import { SqsQueuePublisher } from '../adapters/aws/sqs-queue';
import { HttpQueuePublisher } from '../adapters/local/http-queue-publisher';
import { APP_CONFIG, type AppConfig } from '../shared/config/app-config';
import { HealthController } from '../shared/health/health.controller';
import { ApiKeyGuard } from '../shared/http/api-key.guard';
import { LOGGER, type Logger } from '../shared/logging/logger';
import { QUEUE_PUBLISHER, READINESS_PROBE } from '../shared/ports';
import { RUNTIME_INFO, type RuntimeInfo } from '../shared/runtime/runtime-info';
import { TransactionsController } from './transactions/transactions.controller';
import { TransactionsService } from './transactions/transactions.service';

export interface ApiModuleOptions {
  config: AppConfig;
  runtime: RuntimeInfo;
  logger: Logger;
}

/**
 * Composition root of the api service. The api has exactly one outbound
 * dependency, the queue. It has no DynamoDB, S3 or SNS adapter.
 */
function adapterProviders(config: AppConfig): Provider[] {
  if (config.adapters === 'local') {
    return [
      { provide: QUEUE_PUBLISHER, useValue: new HttpQueuePublisher(config.scorerUrl, config.apiKey) },
      { provide: READINESS_PROBE, useValue: { check: async () => ({ queue: 'up' }) } },
    ];
  }
  const sqs = new SQSClient({ region: config.aws.region });
  return [
    { provide: QUEUE_PUBLISHER, useValue: new SqsQueuePublisher(sqs, config.aws.queueUrl) },
    { provide: READINESS_PROBE, useValue: new AwsReadinessProbe(sqs, config.aws.queueUrl) },
  ];
}

@Module({})
export class ApiModule {
  static register({ config, runtime, logger }: ApiModuleOptions): DynamicModule {
    return {
      module: ApiModule,
      controllers: [HealthController, TransactionsController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: RUNTIME_INFO, useValue: runtime },
        { provide: LOGGER, useValue: logger },
        ...adapterProviders(config),
        ApiKeyGuard,
        TransactionsService,
      ],
    };
  }
}
