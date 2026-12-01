import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { SlotGenerationJob } from './modules/scheduling-appointments/infrastructure/slot-generation.job';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.enableShutdownHooks();

  logger.log('Worker process started (outbox drain + scheduled jobs)');

  // A worker may be deployed or restarted hours after a doctor wrote a
  // template. Recover that backlog without waiting for the nightly sweep.
  try {
    await app.get(SlotGenerationJob).recoverOnStartup();
  } catch (error) {
    const errorKind = error instanceof Error ? error.name : typeof error;
    logger.error({ errorKind }, 'Slot generation startup recovery failed; scheduled sweeps remain active');
  }
}

void bootstrap();
