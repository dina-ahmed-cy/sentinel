import { Body, Controller, HttpCode, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { Transaction } from '../../shared/contracts/transaction';
import { ApiKeyGuard } from '../../shared/http/api-key.guard';
import { TransactionBodyPipe } from '../../shared/http/transaction-body.pipe';
import { TransactionsService } from './transactions.service';

/** Presentation layer of the api: HTTP in, validation, then the application service. */
@Controller('transactions')
@UseGuards(ApiKeyGuard)
export class TransactionsController {
  constructor(private readonly transactions: TransactionsService) {}

  @Post()
  @HttpCode(202)
  async submit(@Body(TransactionBodyPipe) transaction: Transaction, @Res({ passthrough: true }) res: Response) {
    const correlationId = String(res.locals.correlationId);
    const event = await this.transactions.submit(transaction, correlationId);
    return {
      status: 'queued',
      transactionId: event.transaction.transactionId,
      correlationId,
      submittedAt: event.submittedAt,
    };
  }
}
