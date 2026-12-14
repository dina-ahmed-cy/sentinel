/**
 * Ports: the interfaces the application depends on.
 *
 * Each port has a local adapter (no AWS, used for development and benchmarks)
 * and an AWS adapter. Which set is wired is decided in one place per service,
 * from the ADAPTERS environment variable. Domain and application code import
 * only these interfaces, never `@aws-sdk/*` (checked by scripts/check-boundaries.mjs).
 */
import type { Readable } from 'node:stream';
import type { Decision, ImportReport, TransactionSubmitted } from '../contracts/transaction';

export const QUEUE_PUBLISHER = Symbol('QUEUE_PUBLISHER');
export const QUEUE_CONSUMER = Symbol('QUEUE_CONSUMER');
export const DECISION_STORE = Symbol('DECISION_STORE');
export const ALERT_PUBLISHER = Symbol('ALERT_PUBLISHER');
export const OBJECT_STORE = Symbol('OBJECT_STORE');
export const READINESS_PROBE = Symbol('READINESS_PROBE');

export interface QueuePublisher {
  publish(message: TransactionSubmitted): Promise<void>;
}

/**
 * A received message. `ack` removes it from the queue. A message that is not
 * acknowledged becomes visible again (SQS) and, after repeated failures,
 * moves to the dead-letter queue.
 */
export interface ReceivedMessage {
  body: TransactionSubmitted;
  ack(): Promise<void>;
}

export interface QueueConsumer {
  /** Starts pulling messages. At most `maxInFlight` handlers run at once. */
  start(handler: (message: ReceivedMessage) => Promise<void>, maxInFlight: number): void;
  stop(): Promise<void>;
}

export interface DecisionStore {
  /**
   * Stores the decision only if none exists for this transaction.
   * Returns false when the transaction was already scored (a duplicate delivery).
   */
  saveIfAbsent(decision: Decision): Promise<boolean>;
  getDecision(transactionId: string): Promise<Decision | undefined>;
  saveImportReport(report: ImportReport): Promise<void>;
  getImportReport(importId: string): Promise<ImportReport | undefined>;
}

export interface AlertPublisher {
  publishHighRisk(decision: Decision): Promise<void>;
}

export interface ObjectStore {
  /** Reads the whole object into memory. Used by the "buffer" import mode. */
  readAll(key: string): Promise<Buffer>;
  /** Opens the object as a stream. Used by the "stream" import mode. */
  openStream(key: string): Promise<Readable>;
}

export interface ReadinessProbe {
  /** Checks that the external dependencies of this service can be reached. */
  check(): Promise<Record<string, 'up' | 'down'>>;
}
