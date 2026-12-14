import type { Channel, Transaction, TransactionSubmitted } from './transaction';

/**
 * One validator for the Transaction contract, used at every entry point:
 * the api's HTTP body, messages the scorer reads from the queue, and CSV rows
 * in the bulk import. Keeping a single implementation means the services
 * cannot disagree about what a valid transaction is.
 */

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const MCC_PATTERN = /^\d{4}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const CHANNELS: readonly Channel[] = ['card_present', 'online'];
export const MAX_AMOUNT = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateTransaction(input: unknown): ValidationResult<Transaction> {
  if (!isRecord(input)) return { ok: false, errors: ['body must be a JSON object'] };
  const errors: string[] = [];
  const { transactionId, cardRef, amount, currency, merchantCategory, country, homeCountry, channel, occurredAt } = input;

  if (typeof transactionId !== 'string' || !ID_PATTERN.test(transactionId)) errors.push('transactionId must be 1-64 letters, digits, "_" or "-"');
  if (typeof cardRef !== 'string' || !ID_PATTERN.test(cardRef)) errors.push('cardRef must be 1-64 letters, digits, "_" or "-"');
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    errors.push(`amount must be a number greater than 0 and at most ${MAX_AMOUNT}`);
  }
  if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) errors.push('currency must be a 3-letter upper-case ISO 4217 code');
  if (typeof merchantCategory !== 'string' || !MCC_PATTERN.test(merchantCategory)) errors.push('merchantCategory must be 4 digits');
  if (typeof country !== 'string' || !COUNTRY_PATTERN.test(country)) errors.push('country must be a 2-letter upper-case ISO 3166 code');
  if (typeof homeCountry !== 'string' || !COUNTRY_PATTERN.test(homeCountry)) errors.push('homeCountry must be a 2-letter upper-case ISO 3166 code');
  if (typeof channel !== 'string' || !(CHANNELS as readonly string[]).includes(channel)) errors.push(`channel must be one of ${CHANNELS.join(', ')}`);
  if (typeof occurredAt !== 'string' || !ISO_DATE_PATTERN.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    errors.push('occurredAt must be an ISO 8601 timestamp with a time zone, for example 2026-12-14T10:00:00Z');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      transactionId: transactionId as string,
      cardRef: cardRef as string,
      amount: amount as number,
      currency: currency as string,
      merchantCategory: merchantCategory as string,
      country: country as string,
      homeCountry: homeCountry as string,
      channel: channel as Channel,
      occurredAt: occurredAt as string,
    },
  };
}

export function validateTransactionSubmitted(input: unknown): ValidationResult<TransactionSubmitted> {
  if (!isRecord(input)) return { ok: false, errors: ['message must be a JSON object'] };
  const errors: string[] = [];
  if (input.type !== 'TransactionSubmitted') errors.push('type must be TransactionSubmitted');
  if (input.version !== 1) errors.push('version must be 1');
  if (typeof input.correlationId !== 'string' || input.correlationId.length === 0 || input.correlationId.length > 100) {
    errors.push('correlationId must be a non-empty string of at most 100 characters');
  }
  if (input.source !== 'live' && input.source !== 'replay') errors.push('source must be live or replay');
  if (typeof input.submittedAt !== 'string') errors.push('submittedAt must be a string');
  const tx = validateTransaction(input.transaction);
  if (!tx.ok) errors.push(...tx.errors.map((e) => `transaction.${e}`));
  if (errors.length > 0 || !tx.ok) return { ok: false, errors };
  return {
    ok: true,
    value: {
      type: 'TransactionSubmitted',
      version: 1,
      correlationId: input.correlationId as string,
      source: input.source as 'live' | 'replay',
      submittedAt: input.submittedAt as string,
      transaction: tx.value,
    },
  };
}
