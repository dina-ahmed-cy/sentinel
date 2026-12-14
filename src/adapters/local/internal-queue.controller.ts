import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { validateTransactionSubmitted } from '../../shared/contracts/validate';
import { ApiKeyGuard } from '../../shared/http/api-key.guard';
import { InMemoryQueue } from './memory-queue';

/**
 * Inbound half of the local queue adapter. Registered by the scorer module only
 * when ADAPTERS=local: it receives events from the api service's
 * HttpQueuePublisher and puts them on the in-memory queue. In AWS this route
 * does not exist; the api publishes to SQS instead.
 */
@Controller('internal/queue')
@UseGuards(ApiKeyGuard)
export class InternalQueueController {
  constructor(private readonly queue: InMemoryQueue) {}

  @Post('messages')
  @HttpCode(202)
  enqueue(@Body() body: unknown) {
    const parsed = validateTransactionSubmitted(body);
    if (!parsed.ok) throw new BadRequestException({ message: 'Invalid message', errors: parsed.errors });
    this.queue.enqueue(parsed.value);
    return { queued: true, depth: this.queue.depth };
  }
}
