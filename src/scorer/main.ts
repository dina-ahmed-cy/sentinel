import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { applyRemoteConfig } from '../adapters/aws/remote-config';
import { loadConfigFromEnv } from '../shared/config/app-config';
import { requestLogging } from '../shared/http/request-logging.middleware';
import { createLogger, PinoNestLogger } from '../shared/logging/logger';
import { maybeProfileCpu } from '../shared/runtime/cpu-profiler';
import { readBuildInfo, readInstanceId } from '../shared/runtime/runtime-info';
import { ScorerModule } from './scorer.module';

/** Entry point of the scorer service (its own process, its own port). */
async function bootstrap(): Promise<void> {
  let config = loadConfigFromEnv('scorer');
  if (config.adapters === 'aws') config = await applyRemoteConfig(config);
  const logger = createLogger('scorer', config.logLevel);
  const runtime = {
    ...readBuildInfo(),
    instanceId: await readInstanceId(config.adapters === 'aws'),
    region: config.aws.region || 'local',
    node: process.version,
  };

  const app = await NestFactory.create(ScorerModule.register({ config, runtime, logger }), {
    logger: new PinoNestLogger(logger),
  });
  app.use(requestLogging(logger));
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  logger.info(
    {
      port: config.port,
      adapters: config.adapters,
      scoringMode: config.scoringMode,
      importMode: config.importMode,
      poolSize: config.scoringMode === 'pool' ? config.poolSize : 0,
      commit: runtime.commit,
    },
    'scorer service listening',
  );
  // Diagnostics only; off unless CPU_PROFILE_SECONDS is set (see scripts/profile-scoring.mjs).
  await maybeProfileCpu(Number(process.env.CPU_PROFILE_SECONDS ?? 0), process.env.CPU_PROFILE_OUT ?? '', (msg) => logger.warn(msg));
}

bootstrap().catch((error: unknown) => {
  // Logger may not exist yet (for example invalid configuration), so write plain JSON.
  console.error(JSON.stringify({ level: 'fatal', service: 'scorer', msg: 'startup failed', error: String(error) }));
  process.exit(1);
});
