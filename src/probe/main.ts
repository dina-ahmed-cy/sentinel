import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchHeartbeat } from '../adapters/aws/cloudwatch-heartbeat';
import { createLogger } from '../shared/logging/logger';

/**
 * Health probe (AWS profile, third systemd unit on the instance).
 * Every PROBE_INTERVAL_SEC it calls GET /health on both services and publishes
 * how many answered 200 as the SentinelLite/HealthyServices metric.
 */
const region = process.env.AWS_REGION;
const stackName = process.env.STACK_NAME;
if (!region || !stackName) {
  console.error(JSON.stringify({ level: 'fatal', service: 'probe', msg: 'AWS_REGION and STACK_NAME are required' }));
  process.exit(1);
}
const namespace = process.env.METRIC_NAMESPACE || 'SentinelLite';
const intervalMs = Number(process.env.PROBE_INTERVAL_SEC || 60) * 1000;
const targets = [
  process.env.API_HEALTH_URL || 'http://127.0.0.1:3000/health',
  process.env.SCORER_HEALTH_URL || 'http://127.0.0.1:3001/health',
];
const logger = createLogger('probe', process.env.LOG_LEVEL || 'info');
const heartbeat = new CloudWatchHeartbeat(new CloudWatchClient({ region }), namespace, stackName);

async function isHealthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function tick(): Promise<void> {
  const results = await Promise.all(targets.map(isHealthy));
  const healthy = results.filter(Boolean).length;
  try {
    await heartbeat.publish(healthy);
    logger.info({ healthy, of: targets.length }, 'heartbeat published');
  } catch (error) {
    logger.error({ err: error }, 'heartbeat publish failed');
  }
}

void tick();
const timer = setInterval(() => void tick(), intervalMs);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    process.exit(0);
  });
}
