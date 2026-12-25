import { Logger } from '@nestjs/common';
import { AppModule } from '@app/app.module';
import { OrderSyncJobService } from '@order/order-sync-job.service';

describe('AppModule: the check for dead order sync jobs', () => {
  const timeoutMs = 90_000;
  const failDeadJobs = jest.fn();
  let appModule: AppModule;

  beforeEach(() => {
    jest.useFakeTimers();
    failDeadJobs.mockReset().mockResolvedValue(undefined);
    appModule = new AppModule({
      timeoutMs,
      failDeadJobs,
    } as unknown as OrderSyncJobService);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('runs for all jobs, once, one limit after the start', async () => {
    appModule.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(failDeadJobs).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(failDeadJobs.mock.calls).toEqual([[]]);

    await jest.advanceTimersByTimeAsync(10 * timeoutMs);
    expect(failDeadJobs).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not keep the process alive', () => {
    const setTimer = jest.spyOn(global, 'setTimeout');

    appModule.onApplicationBootstrap();

    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(setTimer.mock.results[0].value.hasRef()).toBe(false);
  });

  it('does not run once the app is closed', async () => {
    appModule.onApplicationBootstrap();
    appModule.onModuleDestroy();

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(timeoutMs);
    expect(failDeadJobs).not.toHaveBeenCalled();
  });

  it('logs its failure by class only, and does not stop the app', async () => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    failDeadJobs.mockRejectedValue(new TypeError('a stored value'));

    appModule.onApplicationBootstrap();
    // An unhandled rejection would fail the test
    await jest.advanceTimersByTimeAsync(timeoutMs);

    expect(logError.mock.calls).toEqual([
      ['Could not check for dead order sync jobs: TypeError'],
    ]);
  });
});
