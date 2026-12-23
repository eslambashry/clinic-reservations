import { RefundProcessingJob } from './refund-processing.job';

describe('RefundProcessingJob', () => {
  it('skips a tick while the previous run is still sending, and runs again after it', async () => {
    let finish!: (value: { completed: number; retrying: number }) => void;
    const process = { execute: jest.fn().mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockResolvedValue({ completed: 0, retrying: 0 }) };
    const job = new RefundProcessingJob(process as any);

    const first = job.run();
    await job.run();
    expect(process.execute).toHaveBeenCalledTimes(1);

    finish({ completed: 1, retrying: 0 });
    await first;
    await job.run();
    expect(process.execute).toHaveBeenCalledTimes(2);
  });

  it('is free to run again after a failure', async () => {
    const process = { execute: jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue({ completed: 0, retrying: 0 }) };
    const job = new RefundProcessingJob(process as any);

    await expect(job.run()).rejects.toThrow('db down');
    await expect(job.run()).resolves.toBeUndefined();
  });
});
