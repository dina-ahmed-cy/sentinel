import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';
import { LogAlertPublisher } from '../src/adapters/local/log-alert-publisher';
import { MemoryDecisionStore } from '../src/adapters/local/memory-decision-store';
import { TransactionConsumer } from '../src/scorer/consumer/transaction-consumer.service';
import { DecisionService } from '../src/scorer/decisions/decision.service';
import { ScoringService } from '../src/scorer/scoring/scoring.service';
import type { QueueConsumer, ReceivedMessage } from '../src/shared/ports';
import { silentLogger, testConfig, tx } from './helpers';

/** A queue port that hands messages to the consumer directly. */
class FakeQueue implements QueueConsumer {
  handler?: (message: ReceivedMessage) => Promise<void>;
  maxInFlight = 0;
  stopped = false;
  start(handler: (message: ReceivedMessage) => Promise<void>, maxInFlight: number): void {
    this.handler = handler;
    this.maxInFlight = maxInFlight;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  async deliver(body: unknown): Promise<boolean> {
    let acked = false;
    await this.handler?.({ body: body as ReceivedMessage['body'], ack: async () => void (acked = true) });
    return acked;
  }
}

describe('transaction consumer', () => {
  const config = testConfig('scorer', { SCORING_MODE: 'inline', MODEL_PASSES: '20', CONSUMER_CONCURRENCY: '3' });
  const scoring = new ScoringService(config);
  after(() => scoring.onModuleDestroy());

  function setup() {
    const queue = new FakeQueue();
    const store = new MemoryDecisionStore();
    const consumer = new TransactionConsumer(queue, new DecisionService(scoring, store, new LogAlertPublisher(silentLogger), silentLogger), config, silentLogger);
    consumer.onApplicationBootstrap();
    return { queue, store, consumer };
  }

  it('starts the queue with the configured concurrency', () => {
    const { queue } = setup();
    assert.equal(queue.maxInFlight, 3);
  });

  it('stores a valid event and acknowledges it', async () => {
    const { queue, store } = setup();
    const acked = await queue.deliver({ type: 'TransactionSubmitted', version: 1, correlationId: 'c-1', source: 'live', submittedAt: '2026-12-14T10:00:00Z', transaction: tx({ transactionId: 'ok-1' }) });
    assert.equal(acked, true);
    assert.equal((await store.getDecision('ok-1'))?.verdict, 'approve');
  });

  it('does not acknowledge an invalid event, so SQS can move it to the dead-letter queue', async () => {
    const { queue, consumer } = setup();
    const acked = await queue.deliver({ type: 'TransactionSubmitted', version: 2, transaction: { amount: -1 } });
    assert.equal(acked, false);
    assert.equal(consumer.rejected, 1);
  });

  it('stops the queue on shutdown', async () => {
    const { queue, consumer } = setup();
    await consumer.onApplicationShutdown();
    assert.equal(queue.stopped, true);
  });
});
