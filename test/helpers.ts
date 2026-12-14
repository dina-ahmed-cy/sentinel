import { loadConfigFromEnv, type AppConfig } from '../src/shared/config/app-config';
import type { Transaction } from '../src/shared/contracts/transaction';
import { createLogger } from '../src/shared/logging/logger';

export const silentLogger = createLogger('test', 'silent');

export function tx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    transactionId: 't-1',
    cardRef: 'card-1',
    amount: 120,
    currency: 'EGP',
    merchantCategory: '5411',
    country: 'EG',
    homeCountry: 'EG',
    channel: 'card_present',
    occurredAt: '2026-12-14T10:00:00Z',
    ...overrides,
  };
}

/** A transaction that triggers every rule: always scores "block". */
export function riskyTx(overrides: Partial<Transaction> = {}): Transaction {
  return tx({
    transactionId: 't-risky',
    amount: 7200,
    merchantCategory: '7995',
    country: 'AE',
    channel: 'online',
    occurredAt: '2026-12-14T02:10:00Z',
    ...overrides,
  });
}

export function testConfig(service: 'api' | 'scorer', env: Record<string, string> = {}): AppConfig {
  return loadConfigFromEnv(service, { ADAPTERS: 'local', API_KEY: 'test-key', LOG_LEVEL: 'silent', POOL_SIZE: '2', ...env });
}
