import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { applyRemoteConfig } from '../adapters/aws/remote-config';
import { loadConfigFromEnv } from '../shared/config/app-config';
import { requestLogging } from '../shared/http/request-logging.middleware';
import { createLogger, PinoNestLogger } from '../shared/logging/logger';
import { readBuildInfo, readInstanceId } from '../shared/runtime/runtime-info';
import { ApiModule } from './api.module';

/** Entry point of the api service (its own process, its own port). */
async function bootstrap(): Promise<void> {
  let config = loadConfigFromEnv('api');
  if (config.adapters === 'aws') config = await applyRemoteConfig(config);
  const logger = createLogger('api', config.logLevel);
  const runtime = {
    ...readBuildInfo(),
    instanceId: await readInstanceId(config.adapters === 'aws'),
    region: config.aws.region || 'local',
    node: process.version,
  };

  const app = await NestFactory.create(ApiModule.register({ config, runtime, logger }), {
    logger: new PinoNestLogger(logger),
  });
  app.use(requestLogging(logger));
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port, adapters: config.adapters, commit: runtime.commit }, 'api service listening');
}

bootstrap().catch((error: unknown) => {
  console.error(JSON.stringify({ level: 'fatal', service: 'api', msg: 'startup failed', error: String(error) }));
  process.exit(1);
});
