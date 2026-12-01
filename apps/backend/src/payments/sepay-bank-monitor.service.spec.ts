import { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../database/prisma/prisma.service.js';
import { requestContext } from '../observability/context.js';
import { logger } from '../observability/logger.js';
import { captureUnexpected } from '../observability/sentry.js';
import { SepayBankMonitorService } from './sepay-bank-monitor.service.js';

vi.mock('../observability/sentry.js', () => ({ captureUnexpected: vi.fn() }));

const empty = {
  receivedCount: 0n,
  staleReceivedCount: 0n,
  oldestReceivedAgeSeconds: 0n,
  unresolvedExceptionCount: 0n,
  overdueExceptionCount: 0n,
  unresolvedConflictCount: 0n,
  latePaymentCount: 0n,
  amountMismatchCount: 0n,
  pendingRefundCount: 0n,
  approvedPendingRefundCount: 0n,
  overdueRefundCount: 0n,
  oldestPendingRefundAgeSeconds: 0n,
};

function setup(
  counts: Record<string, unknown> = empty,
  settings: Record<string, string> = {},
) {
  const query = vi.fn().mockResolvedValue([counts]);
  const execute = vi.fn().mockResolvedValue(0);
  const client = { $queryRaw: query, $executeRaw: execute };
  const transaction = vi.fn((work: (tx: typeof client) => Promise<unknown>) =>
    work(client),
  );
  const prisma = { $transaction: transaction } as unknown as PrismaService;
  return {
    monitor: new SepayBankMonitorService(prisma, new ConfigService(settings)),
    query,
    execute,
    transaction,
  };
}

describe('SepayBankMonitorService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('collects one count-only database snapshot with default thresholds', async () => {
    const { monitor, query, execute, transaction } = setup({
      ...empty,
      receivedCount: 3n,
      oldestReceivedAgeSeconds: 170n,
      oldestPendingRefundAgeSeconds: -10n,
      accountNumber: 'synthetic-private-account',
      evidenceNote: 'synthetic-private-evidence',
    });
    const snapshot = await monitor.collect();
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      maxWait: 2_000,
      timeout: 10_000,
    });
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        text: 'SET TRANSACTION READ ONLY',
      }),
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        text: "SET LOCAL statement_timeout = '5s'",
      }),
    );
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toMatchObject({
      values: [
        300,
        'PaymentProviderTransaction',
        'BANK_TRANSACTION_RESOLVED',
        300,
        86_400,
      ],
      text: expect.stringContaining('statement_timestamp()'),
    });
    expect(snapshot).toMatchObject({
      receivedCount: 3,
      oldestReceivedAgeSeconds: 170,
      oldestPendingRefundAgeSeconds: 0,
      durationMs: expect.any(Number),
    });
    expect(snapshot).not.toHaveProperty('accountNumber');
    expect(snapshot).not.toHaveProperty('evidenceNote');
  });

  it('emits a sanitized heartbeat and alert in a dedicated job context', async () => {
    const { monitor } = setup({
      ...empty,
      unresolvedConflictCount: 1n,
      accountNumber: 'synthetic-private-account',
      providerTransactionId: 'synthetic-private-provider-id',
      evidenceNote: 'synthetic-private-note',
      transferReference: 'synthetic-private-reference',
    });
    const context: unknown[] = [];
    const emit = vi.spyOn(logger, 'emit').mockImplementation(() => {
      context.push(requestContext.getStore());
    });
    const snapshot = await monitor.report();
    expect(emit).toHaveBeenNthCalledWith(
      1,
      'info',
      'payment.bank_monitoring.heartbeat',
      snapshot,
    );
    expect(emit).toHaveBeenNthCalledWith(
      2,
      'warn',
      'payment.bank_monitoring.alert',
      {
        ...snapshot,
        reason: 'BANK_RECONCILIATION_REQUIRED',
      },
    );
    expect(JSON.stringify(emit.mock.calls)).not.toContain('synthetic-private');
    expect(context[0]).toEqual({
      jobType: 'payment.bank_monitoring',
      jobId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(context[1]).toEqual(context[0]);
  });

  it.each([
    'staleReceivedCount',
    'overdueExceptionCount',
    'overdueRefundCount',
  ] as const)('issues an alert when %s is positive', async (counter) => {
    const { monitor } = setup({ ...empty, [counter]: 1n });
    const emit = vi.spyOn(logger, 'emit').mockImplementation(() => undefined);
    await monitor.report();
    expect(emit).toHaveBeenCalledWith(
      'warn',
      'payment.bank_monitoring.alert',
      expect.objectContaining({
        reason: 'BANK_RECONCILIATION_REQUIRED',
        [counter]: 1,
      }),
    );
  });

  it('captures a failed read once with no successful heartbeat, then can report again', async () => {
    const { monitor, query } = setup();
    const error = new Error('unexpected private query or bank identifiers');
    query.mockRejectedValueOnce(error);
    const emit = vi.spyOn(logger, 'emit').mockImplementation(() => undefined);
    await expect(monitor.report()).rejects.toBe(error);
    expect(captureUnexpected).toHaveBeenCalledExactlyOnceWith(error);
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      'error',
      'payment.bank_monitoring.failed',
      { errorCode: 'Error' },
    );
    expect(JSON.stringify(emit.mock.calls)).not.toContain(error.message);
    emit.mockClear();

    await monitor.report();
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      'info',
      'payment.bank_monitoring.heartbeat',
      expect.objectContaining({ receivedCount: 0, overdueRefundCount: 0 }),
    );
  });

  it.each([
    ['SEPAY_BANK_RECONCILIATION_ALERT_AFTER_SECONDS', '0'],
    ['SEPAY_BANK_RECONCILIATION_ALERT_AFTER_SECONDS', '604801'],
    ['SEPAY_BANK_RECONCILIATION_REFUND_ALERT_AFTER_SECONDS', '0.5'],
    ['SEPAY_BANK_RECONCILIATION_REFUND_ALERT_AFTER_SECONDS', '2592001'],
  ])('rejects invalid threshold %s=%s', (key, input) => {
    expect(() => setup(empty, { [key]: input })).toThrow(key);
  });
});
