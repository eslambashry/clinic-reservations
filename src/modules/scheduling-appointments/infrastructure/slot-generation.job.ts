import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { GenerateSlotsOptions, GenerateSlotsUseCase } from '../application/generate-slots.use-case';

const RECENT_TEMPLATE_LOOKBACK_MS = 15 * 60_000;
const STARTUP_TEMPLATE_LOOKBACK_MS = 24 * 60 * 60_000;

/**
 * File 12 Part 33.10: a thin `@Cron()` wrapper around `GenerateSlotsUseCase`,
 * declared inside `scheduling-appointments` itself (Part 04's own stated
 * example: "the hold-expiry sweep lives in `scheduling-appointments`, not a
 * generic jobs dumping ground") rather than registered on `WorkerModule`
 * like `OutboxWorker`. It is instantiated in both the API and worker
 * processes (both bootstrap `AppModule`), but the `@Cron` registration only
 * actually fires in the worker process, since only `WorkerModule` imports
 * `ScheduleModule.forRoot()` — `@nestjs/schedule`'s discovery scans the
 * whole app graph regardless of which module declared the provider.
 */
@Injectable()
export class SlotGenerationJob {
  private readonly logger = new Logger(SlotGenerationJob.name);
  private running = false;

  constructor(@Inject(GenerateSlotsUseCase) private readonly generateSlots: GenerateSlotsUseCase) {}

  @Cron(CronExpression.EVERY_DAY_AT_1AM)
  async run(): Promise<void> {
    await this.sweep();
  }

  // New templates need not wait for the nightly rolling-window sweep. The
  // lookback spans three ticks, so a skipped tick or short interruption
  // does not lose a schedule change. The nightly sweep remains the backstop.
  @Cron(CronExpression.EVERY_5_MINUTES)
  async catchUpRecentTemplates(): Promise<void> {
    await this.sweep({ updatedSince: new Date(Date.now() - RECENT_TEMPLATE_LOOKBACK_MS) });
  }

  /** Recover a recent backlog once, after the worker process has bootstrapped.
   * This is deliberately called from worker.ts, not a provider lifecycle hook:
   * API processes also instantiate this job, but must never generate slots.
   */
  async recoverOnStartup(): Promise<void> {
    await this.sweep({ updatedSince: new Date(Date.now() - STARTUP_TEMPLATE_LOOKBACK_MS) }, true);
  }

  private async sweep(options?: GenerateSlotsOptions, startupRecovery = false): Promise<void> {
    // Nest Schedule 4 does not wait for the previous callback; both cron
    // entry points share this guard (including the coincident 01:00 tick).
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.generateSlots.execute(options);
      if (result.affiliationsProcessed === 0 && options?.updatedSince && !startupRecovery) return;
      const label = startupRecovery ? 'Slot generation startup recovery' : 'Slot generation run';
      this.logger.log(`${label}: ${result.affiliationsProcessed} affiliations, ${result.slotsCreated} slots created`);
    } finally {
      this.running = false;
    }
  }
}
