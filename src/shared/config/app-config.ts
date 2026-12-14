import { availableParallelism } from 'node:os';
import type { Thresholds } from '../contracts/transaction';

/**
 * Twelve-factor configuration: every value comes from the environment.
 * In the AWS profile, two values are then overridden from AWS at startup:
 *  - thresholds and the alert cap from an SSM Parameter Store parameter (configuration)
 *  - the API key from Secrets Manager (a secret)
 * See src/adapters/aws/remote-config.ts.
 */

export type ServiceName = 'api' | 'scorer' | 'probe';
export type AdapterProfile = 'local' | 'aws';
export type ScoringMode = 'inline' | 'pool';
export type ImportMode = 'buffer' | 'stream';

export interface AwsSettings {
  region: string;
  queueUrl: string;
  alertTopicArn: string;
  tableName: string;
  bucketName: string;
  configParameterName: string;
  apiKeySecretArn: string;
  metricNamespace: string;
}

export interface AppConfig {
  service: ServiceName;
  adapters: AdapterProfile;
  port: number;
  /** Where the api's local queue adapter sends messages (local profile only) */
  scorerUrl: string;
  scoringMode: ScoringMode;
  importMode: ImportMode;
  thresholds: Thresholds;
  modelPasses: number;
  poolSize: number;
  consumerConcurrency: number;
  alertsPerMinute: number;
  apiKey: string;
  localDataDir: string;
  logLevel: string;
  aws: AwsSettings;
}

function str(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v === '' ? fallback : v;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${raw}"`);
  return n;
}

function oneOf<T extends string>(env: NodeJS.ProcessEnv, key: string, allowed: readonly T[], fallback: T): T {
  const v = str(env, key, fallback);
  if (!(allowed as readonly string[]).includes(v)) {
    throw new Error(`${key} must be one of ${allowed.join(', ')}, got "${v}"`);
  }
  return v as T;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`${key} is required when ADAPTERS=aws`);
  return v;
}

/** Reads configuration from the environment and validates it. Throws on invalid values. */
export function loadConfigFromEnv(service: ServiceName, env: NodeJS.ProcessEnv = process.env): AppConfig {
  const adapters = oneOf(env, 'ADAPTERS', ['local', 'aws'] as const, 'local');
  const defaultPool = Math.max(1, availableParallelism() - 1);
  const poolSize = int(env, 'POOL_SIZE', defaultPool);
  const defaultPort = service === 'api' ? 3000 : service === 'scorer' ? 3001 : 0;

  const aws: AwsSettings =
    adapters === 'aws'
      ? {
          region: required(env, 'AWS_REGION'),
          queueUrl: service === 'probe' ? '' : required(env, 'QUEUE_URL'),
          alertTopicArn: service === 'scorer' ? required(env, 'ALERT_TOPIC_ARN') : str(env, 'ALERT_TOPIC_ARN', ''),
          tableName: service === 'scorer' ? required(env, 'TABLE_NAME') : '',
          bucketName: service === 'scorer' ? required(env, 'BUCKET_NAME') : '',
          configParameterName: service === 'probe' ? '' : required(env, 'CONFIG_PARAMETER_NAME'),
          apiKeySecretArn: service === 'probe' ? '' : required(env, 'API_KEY_SECRET_ARN'),
          metricNamespace: str(env, 'METRIC_NAMESPACE', 'SentinelLite'),
        }
      : {
          region: '',
          queueUrl: '',
          alertTopicArn: '',
          tableName: '',
          bucketName: '',
          configParameterName: '',
          apiKeySecretArn: '',
          metricNamespace: 'SentinelLite',
        };

  const config: AppConfig = {
    service,
    adapters,
    port: int(env, service === 'api' ? 'API_PORT' : 'SCORER_PORT', defaultPort),
    scorerUrl: str(env, 'SCORER_URL', 'http://127.0.0.1:3001'),
    scoringMode: oneOf(env, 'SCORING_MODE', ['inline', 'pool'] as const, 'pool'),
    importMode: oneOf(env, 'IMPORT_MODE', ['buffer', 'stream'] as const, 'stream'),
    thresholds: {
      review: int(env, 'RISK_REVIEW_THRESHOLD', 40),
      block: int(env, 'RISK_BLOCK_THRESHOLD', 70),
    },
    modelPasses: int(env, 'MODEL_PASSES', 1000),
    poolSize,
    consumerConcurrency: int(env, 'CONSUMER_CONCURRENCY', poolSize),
    alertsPerMinute: int(env, 'ALERTS_PER_MINUTE', 5),
    // Local profile only. In the AWS profile the key is replaced from Secrets Manager.
    apiKey: str(env, 'API_KEY', adapters === 'local' ? 'local-dev-key' : ''),
    localDataDir: str(env, 'LOCAL_DATA_DIR', 'data'),
    logLevel: str(env, 'LOG_LEVEL', 'info'),
    aws,
  };
  validate(config);
  return config;
}

export function validate(config: AppConfig): void {
  const { review, block } = config.thresholds;
  if (!(review > 0 && review < block && block <= 100)) {
    throw new Error(`Invalid thresholds: review=${review}, block=${block}. Need 0 < review < block <= 100`);
  }
  if (config.poolSize < 1) throw new Error('POOL_SIZE must be at least 1');
  if (config.consumerConcurrency < 1) throw new Error('CONSUMER_CONCURRENCY must be at least 1');
  if (config.modelPasses < 1) throw new Error('MODEL_PASSES must be at least 1');
}

export const APP_CONFIG = Symbol('APP_CONFIG');
