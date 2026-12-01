import { ConfigService } from '@nestjs/config';
import { logger } from '../observability/logger.js';
import type { SepayBankMonitorService } from './sepay-bank-monitor.service.js';
import { SepayBankReconciliationScheduler } from './sepay-bank-reconciliation.scheduler.js';
import type {
  SepayBankReconciliationResult,
  SepayBankReconciliationService,
} from './sepay-bank-reconciliation.service.js';

const result: SepayBankReconciliationResult = {
  candidateCount: 0,
  attemptedCount: 0,
  failedCount: 0,
  batchSize: 20,
  durationMs: 1,
};

function fixture(
  reconciliationEnabled = 'true',
  checkoutEnabled = 'false',
  intervalSeconds = '1',
) {
  const sweepReceived = vi
    .fn<() => Promise<SepayBankReconciliationResult>>()
    .mockResolvedValue(result);
  const report = vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined);
  const config = new ConfigService({
    SEPAY_BANK_RECONCILIATION_ENABLED: reconciliationEnabled,
    SEPAY_BANK_RECONCILIATION_INTERVAL_SECONDS: intervalSeconds,
    SEPAY_BANK_QR_ENABLED: checkoutEnabled,
  });
  const scheduler = new SepayBankReconciliationScheduler(
    { sweepReceived } as unknown as SepayBankReconciliationService,
    { report } as unknown as SepayBankMonitorService,
    config,
  );
  return { scheduler, sweepReceived, report };
}

describe('SepayBankReconciliationScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('stays disabled when only Bank QR initiation is enabled', async () => {
    const { scheduler, sweepReceived, report } = fixture('false', 'true');
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(2_000);
    scheduler.onApplicationShutdown();
    expect(sweepReceived).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('runs independently of checkout and reports after a failed sweep, then stops on shutdown', async () => {
    const { scheduler, sweepReceived, report } = fixture();
    sweepReceived.mockRejectedValueOnce(new Error('Synthetic sweep error'));
    report.mockRejectedValueOnce(new Error('Synthetic monitor error'));
    scheduler.onModuleInit();
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sweepReceived).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.invocationCallOrder[0]).toBeGreaterThan(
      sweepReceived.mock.invocationCallOrder[0]!,
    );

    scheduler.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sweepReceived).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('skips another tick when the preceding sweep is still running', async () => {
    const { scheduler, sweepReceived, report } = fixture();
    const emit = vi.spyOn(logger, 'emit').mockImplementation(() => undefined);
    let finish!: (value: SepayBankReconciliationResult) => void;
    sweepReceived.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    scheduler.onModuleInit();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(sweepReceived).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      'warn',
      'payment.bank_reconciliation.skipped',
      { reason: 'PREVIOUS_SWEEP_RUNNING' },
    );

    finish(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sweepReceived).toHaveBeenCalledTimes(2);
    scheduler.onApplicationShutdown();
  });

  it('rejects an interval above its configured maximum', () => {
    expect(() => fixture('true', 'false', '3601')).toThrow(
      'SEPAY_BANK_RECONCILIATION_INTERVAL_SECONDS',
    );
  });
});
