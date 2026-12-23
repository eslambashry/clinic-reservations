import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ProcessPendingRefundsUseCase } from '../application/process-pending-refunds.use-case';

/** Every minute: send requested refunds to the payment gateway. Only fires in the worker (registered like `HoldExpiryJob`). */
@Injectable()
export class RefundProcessingJob {
  private readonly logger = new Logger(RefundProcessingJob.name);
  private running = false;

  constructor(@Inject(ProcessPendingRefundsUseCase) private readonly processRefunds: ProcessPendingRefundsUseCase) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async run(): Promise<void> {
    // Gateway calls can outlast the interval; the per-row claim is the real guard, this only avoids pointless overlap.
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const result = await this.processRefunds.execute();
      if (result.completed > 0 || result.retrying > 0) {
        this.logger.log(`Refunds: ${result.completed} completed, ${result.retrying} to retry`);
      }
    } finally {
      this.running = false;
    }
  }
}
