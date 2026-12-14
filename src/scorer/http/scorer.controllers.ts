import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import type { Transaction } from '../../shared/contracts/transaction';
import { ApiKeyGuard } from '../../shared/http/api-key.guard';
import { TransactionBodyPipe } from '../../shared/http/transaction-body.pipe';
import { EventLoopMonitor } from '../../shared/runtime/event-loop-monitor';
import { TransactionConsumer } from '../consumer/transaction-consumer.service';
import { DecisionService } from '../decisions/decision.service';
import { ImportService } from '../imports/import.service';
import { ScoringService } from '../scoring/scoring.service';

const OBJECT_KEY_PATTERN = /^[A-Za-z0-9._\/-]{1,200}$/;

/**
 * POST /score scores one transaction synchronously and returns the result
 * without storing it. It exists so the CPU-heavy path can be load-tested
 * directly (bottleneck 1); the production path is the queue consumer, which
 * calls the same ScoringService.
 */
@Controller()
@UseGuards(ApiKeyGuard)
export class ScoreController {
  constructor(private readonly scoring: ScoringService) {}

  @Post('score')
  @HttpCode(200)
  score(@Body(TransactionBodyPipe) transaction: Transaction) {
    return this.scoring.score(transaction);
  }
}

/** Read side: the scorer is the only service that owns and reads the decision table. */
@Controller('decisions')
@UseGuards(ApiKeyGuard)
export class DecisionsController {
  constructor(private readonly decisions: DecisionService) {}

  @Get(':transactionId')
  async get(@Param('transactionId') transactionId: string) {
    const decision = await this.decisions.getDecision(transactionId);
    if (!decision) throw new NotFoundException(`No decision for transaction ${transactionId}`);
    return decision;
  }
}

@Controller('imports')
@UseGuards(ApiKeyGuard)
export class ImportsController {
  constructor(private readonly imports: ImportService) {}

  /** Runs a bulk import of a CSV object and returns its summary report. */
  @Post()
  @HttpCode(201)
  run(@Body() body: { objectKey?: unknown; mode?: unknown }) {
    if (typeof body?.objectKey !== 'string' || !OBJECT_KEY_PATTERN.test(body.objectKey) || body.objectKey.includes('..')) {
      throw new BadRequestException('objectKey must be 1-200 characters of letters, digits, ".", "_", "/" or "-", without ".."');
    }
    if (body.mode !== undefined && body.mode !== 'buffer' && body.mode !== 'stream') {
      throw new BadRequestException('mode must be buffer or stream');
    }
    return this.imports.run(body.objectKey, body.mode as 'buffer' | 'stream' | undefined);
  }

  @Get(':importId')
  async get(@Param('importId') importId: string) {
    const report = await this.imports.getReport(importId);
    if (!report) throw new NotFoundException(`No import ${importId}`);
    return report;
  }
}

/** Runtime metrics used by the benchmarks: event-loop delay and utilization, pool and consumer counters. */
@Controller('metrics')
@UseGuards(ApiKeyGuard)
export class MetricsController {
  constructor(
    private readonly monitor: EventLoopMonitor,
    private readonly scoring: ScoringService,
    private readonly decisions: DecisionService,
    private readonly consumer: TransactionConsumer,
  ) {}

  @Get()
  get() {
    return {
      eventLoop: this.monitor.stats(),
      pool: this.scoring.stats(),
      decisions: { processed: this.decisions.processed, duplicates: this.decisions.duplicates, rejected: this.consumer.rejected },
      memory: process.memoryUsage(),
    };
  }

  @Post('reset')
  @HttpCode(204)
  reset(): void {
    this.monitor.reset();
  }
}
