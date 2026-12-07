import { CronExpression } from '@nestjs/schedule';
import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import { GenerateSlotsUseCase } from '../application/generate-slots.use-case';
import { SlotGenerationJob } from './slot-generation.job';

describe('SlotGenerationJob', () => {
  function setup() {
    const execute = jest.fn<ReturnType<GenerateSlotsUseCase['execute']>, Parameters<GenerateSlotsUseCase['execute']>>();
    const job = new SlotGenerationJob({ execute } as unknown as GenerateSlotsUseCase);
    return { job, execute };
  }

  it('checks for newly saved templates throughout the day rather than overnight only', () => {
    expect(Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, SlotGenerationJob.prototype.catchUpRecentTemplates)).toMatchObject({
      cronTime: CronExpression.EVERY_5_MINUTES,
    });
    expect(Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, SlotGenerationJob.prototype.run)).toMatchObject({
      cronTime: CronExpression.EVERY_DAY_AT_1AM,
    });
  });

  it('skips an overlapping tick and accepts the next tick once the current one completes', async () => {
    const { job, execute } = setup();
    const result = { affiliationsProcessed: 1, slotsCreated: 2 };
    let release!: () => void;
    execute.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(result);
    })).mockResolvedValue(result);

    const firstTick = job.run();
    await job.catchUpRecentTemplates();
    expect(execute).toHaveBeenCalledTimes(1);
    release();
    await firstTick;
    await job.catchUpRecentTemplates();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('limits the fast sweep to recently updated templates', async () => {
    const { job, execute } = setup();
    execute.mockResolvedValue({ affiliationsProcessed: 0, slotsCreated: 0 });
    const now = new Date('2026-12-01T21:10:00Z');
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now.valueOf());
    try {
      await job.catchUpRecentTemplates();
      expect(execute).toHaveBeenCalledWith({ updatedSince: new Date('2026-12-01T20:55:00Z') });
      await job.run();
      expect(execute).toHaveBeenLastCalledWith(undefined);
    } finally {
      spy.mockRestore();
    }
  });

  it('recovers schedules missed before worker startup, then keeps regular ticks narrow', async () => {
    const { job, execute } = setup();
    execute.mockResolvedValue({ affiliationsProcessed: 1, slotsCreated: 0 });
    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T22:49:00Z'));
    try {
      await job.recoverOnStartup();
      await job.catchUpRecentTemplates();
      expect(execute).toHaveBeenNthCalledWith(1, { updatedSince: new Date('2026-11-30T22:49:00Z') });
      expect(execute).toHaveBeenNthCalledWith(2, { updatedSince: new Date('2026-12-01T22:34:00Z') });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not block future ticks after a failed sweep', async () => {
    const { job, execute } = setup();
    const result = { affiliationsProcessed: 1, slotsCreated: 0 };
    execute.mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValueOnce(result);

    await expect(job.run()).rejects.toThrow('temporary failure');
    await expect(job.run()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
