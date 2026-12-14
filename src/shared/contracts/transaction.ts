/**
 * Message contract shared by the `api` and `scorer` services.
 *
 * This file and `src/shared/ports` are the only code the two services share.
 * Everything else lives under one service's own folder.
 */

export type Channel = 'card_present' | 'online';

export interface Transaction {
  transactionId: string;
  /** Opaque card reference. Real card numbers never enter this system. */
  cardRef: string;
  /** Amount in major units, for example 125.5 */
  amount: number;
  currency: string;
  /** ISO 18245 merchant category code, as four digits */
  merchantCategory: string;
  /** ISO 3166 alpha-2 country where the transaction happened */
  country: string;
  /** ISO 3166 alpha-2 country where the card was issued */
  homeCountry: string;
  channel: Channel;
  /** ISO 8601 timestamp of the transaction */
  occurredAt: string;
}

export type MessageSource = 'live' | 'replay';

/** The event the `api` publishes and the `scorer` consumes. */
export interface TransactionSubmitted {
  type: 'TransactionSubmitted';
  version: 1;
  correlationId: string;
  source: MessageSource;
  submittedAt: string;
  transaction: Transaction;
}

export type Verdict = 'approve' | 'review' | 'block';

/** Score cut-offs. Configuration, loaded from SSM Parameter Store in AWS. */
export interface Thresholds {
  /** Score at or above this is "review" */
  review: number;
  /** Score at or above this is "block" */
  block: number;
}

export interface Decision {
  transactionId: string;
  cardRef: string;
  correlationId: string;
  /** 0 to 100 */
  score: number;
  ruleScore: number;
  modelScore: number;
  verdict: Verdict;
  reasons: string[];
  scoredAt: string;
}

export interface ImportReport {
  importId: string;
  objectKey: string;
  mode: 'buffer' | 'stream';
  rows: number;
  invalidRows: number;
  verdicts: Record<Verdict, number>;
  /** The highest rule scores seen, at most 5 */
  topFlagged: Array<{ transactionId: string; score: number; reasons: string[] }>;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}
