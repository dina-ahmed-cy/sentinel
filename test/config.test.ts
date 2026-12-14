import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { loadConfigFromEnv } from '../src/shared/config/app-config';

describe('configuration from the environment', () => {
  it('has working local defaults', () => {
    const c = loadConfigFromEnv('scorer', {});
    assert.equal(c.adapters, 'local');
    assert.equal(c.port, 3001);
    assert.equal(c.scoringMode, 'pool');
    assert.equal(c.importMode, 'stream');
    assert.deepEqual(c.thresholds, { review: 40, block: 70 });
    assert.equal(c.apiKey, 'local-dev-key');
  });

  it('rejects unknown modes and inconsistent thresholds', () => {
    assert.throws(() => loadConfigFromEnv('scorer', { SCORING_MODE: 'fast' }), /SCORING_MODE must be one of/);
    assert.throws(() => loadConfigFromEnv('scorer', { RISK_REVIEW_THRESHOLD: '80', RISK_BLOCK_THRESHOLD: '70' }), /Invalid thresholds/);
    assert.throws(() => loadConfigFromEnv('scorer', { POOL_SIZE: 'abc' }), /POOL_SIZE must be a number/);
  });

  it('requires the AWS resource settings in the AWS profile and has no default API key', () => {
    assert.throws(() => loadConfigFromEnv('scorer', { ADAPTERS: 'aws', AWS_REGION: 'us-east-1' }), /QUEUE_URL is required/);
    const c = loadConfigFromEnv('api', {
      ADAPTERS: 'aws',
      AWS_REGION: 'us-east-1',
      QUEUE_URL: 'https://sqs/q',
      CONFIG_PARAMETER_NAME: '/sentinel/config',
      API_KEY_SECRET_ARN: 'arn:secret',
    });
    assert.equal(c.apiKey, '', 'the key must come from Secrets Manager, not a default');
    assert.equal(c.aws.tableName, '', 'the api has no table');
  });
});
