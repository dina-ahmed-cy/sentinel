import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import type { Transaction } from '../contracts/transaction';
import { validateTransaction } from '../contracts/validate';

/** Validates an HTTP body against the shared Transaction contract; 400 with every error otherwise. */
@Injectable()
export class TransactionBodyPipe implements PipeTransform<unknown, Transaction> {
  transform(value: unknown): Transaction {
    const result = validateTransaction(value);
    if (!result.ok) throw new BadRequestException({ message: 'Invalid transaction', errors: result.errors });
    return result.value;
  }
}
