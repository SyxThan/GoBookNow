import { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../database/prisma/prisma.service.js';
import { bindContext, requestContext } from '../observability/context.js';
import { logger } from '../observability/logger.js';
import { captureUnexpected } from '../observability/sentry.js';
import type { SepayBankPaymentService } from './sepay-bank-payment.service.js';
import { SepayBankReconciliationService } from './sepay-bank-reconciliation.service.js';

vi.mock('../observability/sentry.js', () => ({ captureUnexpected: vi.fn() }));

const clock = new Date('2026-12-01T08:00:00.000Z');
const cutoff = new Date('2026-12-01T07:59:30.000Z');
const first = {
  id: '11111111-1111-4111-8111-111111111111',
  receivedAt: new Date('2026-12-01T07:58:00.000Z'),
};
const second = {
  id: '22222222-2222-4222-8222-222222222222',
  receivedAt: first.receivedAt,
};

function fixture(config: Record<string, string> = {}) {
  const queryRaw = vi.fn().mockResolvedValue([{ now: clock }]);
  const executeRaw = vi.fn().mockResolvedValue(0);
  const findMany = vi.fn().mockResolvedValue([]);
  const processTransaction = vi
    .fn<(id: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const client = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    paymentProviderTransaction: { findMany },
  };
  const discovery = vi.fn(
    async (work: (transaction: typeof client) => Promise<unknown>) =>
      work(client),
  );
  const prisma = { $transaction: discovery } as unknown as PrismaService;
  const bankPayments = {
    processTransaction,
  } as unknown as SepayBankPaymentService;
  const service = new SepayBankReconciliationService(
    prisma,
    bankPayments,
    new ConfigService(config),
  );
  return {
    service,
    queryRaw,
    executeRaw,
    client,
    discovery,
    findMany,
    processTransaction,
  };
}

describe('SepayBankReconciliationService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(captureUnexpected).mockClear();
  });

  it('selects only aged SePay RECEIVED rows in a bounded read-only transaction that finishes before settlement', async () => {
    const {
      service,
      findMany,
      processTransaction,
      queryRaw,
      executeRaw,
      client,
      discovery,
    } = fixture();
    findMany.mockResolvedValueOnce([first]);
    let committed = false;
    discovery.mockImplementationOnce(async (work) => {
      const rows = await work(client);
      committed = true;
      return rows;
    });
    processTransaction.mockImplementationOnce(async () => {
      expect(committed).toBe(true);
    });

    await expect(service.sweepReceived()).resolves.toMatchObject({
      candidateCount: 1,
      attemptedCount: 1,
      failedCount: 0,
      batchSize: 20,
    });
    expect(queryRaw.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([expect.stringContaining('clock_timestamp()')]),
    );
    expect(discovery).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      maxWait: 2_000,
      timeout: 10_000,
    });
    expect(executeRaw).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ text: 'SET TRANSACTION READ ONLY' }),
    );
    expect(executeRaw).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ text: "SET LOCAL statement_timeout = '5s'" }),
    );
    expect(findMany).toHaveBeenCalledWith({
      where: {
        provider: 'SEPAY',
        status: 'RECEIVED',
        receivedAt: { lte: cutoff },
      },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: 20,
      select: { id: true, receivedAt: true },
    });
    expect(processTransaction).toHaveBeenCalledExactlyOnceWith(first.id);
  });

  it('moves past a failing oldest receipt, advances ties by ID and wraps back after the tail', async () => {
    const failure = new Error(
      'Synthetic processor error, never log this detail',
    );
    const { service, findMany, processTransaction } = fixture({
      SEPAY_BANK_RECONCILIATION_BATCH_SIZE: '1',
    });
    findMany
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([first]);
    processTransaction.mockRejectedValueOnce(failure);

    expect(await service.sweepReceived()).toMatchObject({
      attemptedCount: 1,
      failedCount: 1,
    });
    expect(await service.sweepReceived()).toMatchObject({
      attemptedCount: 1,
      failedCount: 0,
    });
    expect(await service.sweepReceived()).toMatchObject({
      attemptedCount: 1,
      failedCount: 0,
    });
    expect(processTransaction.mock.calls).toEqual([
      [first.id],
      [second.id],
      [first.id],
    ]);
    expect(findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          provider: 'SEPAY',
          status: 'RECEIVED',
          receivedAt: { lte: cutoff },
          OR: [
            { receivedAt: { gt: first.receivedAt } },
            { receivedAt: first.receivedAt, id: { gt: first.id } },
          ],
        },
      }),
    );
    expect(findMany).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        where: {
          provider: 'SEPAY',
          status: 'RECEIVED',
          receivedAt: { lte: cutoff },
        },
      }),
    );
    expect(captureUnexpected).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('isolates item and sweep contexts so one settled Booking does not appear in the next item’s error', async () => {
    const { service, findMany, processTransaction } = fixture();
    findMany.mockResolvedValueOnce([first, second]);
    const messages: Array<{
      level: string;
      event: string;
      fields: unknown;
      context: unknown;
    }> = [];
    vi.spyOn(logger, 'emit').mockImplementation((level, event, fields) => {
      messages.push({
        level,
        event,
        fields,
        context: requestContext.getStore(),
      });
    });
    processTransaction
      .mockImplementationOnce(async () =>
        bindContext({ bookingId: first.id, paymentId: second.id }),
      )
      .mockRejectedValueOnce(
        new Error('Sensitive original body/account fixture'),
      );

    expect(await service.sweepReceived()).toMatchObject({
      attemptedCount: 2,
      failedCount: 1,
    });
    const failure = messages.find(
      ({ event }) => event === 'payment.bank_reconciliation.item_failed',
    );
    const complete = messages.find(
      ({ event }) => event === 'payment.bank_reconciliation.completed',
    );
    expect(failure).toMatchObject({
      fields: { bankTransactionId: second.id, errorCode: 'Error' },
      context: { jobType: 'payment.bank_reconciliation.item' },
    });
    expect(failure?.context).not.toHaveProperty('bookingId');
    expect(failure?.context).not.toHaveProperty('paymentId');
    expect(complete?.context).not.toHaveProperty('bookingId');
    expect(complete?.context).toMatchObject({
      jobType: 'payment.bank_reconciliation',
    });
    expect(JSON.stringify(messages)).not.toContain(
      'Sensitive original body/account fixture',
    );
  });

  it('reports a candidate discovery error once and does not call settlement', async () => {
    const { service, findMany, processTransaction } = fixture();
    const failure = new Error('Synthetic database error');
    findMany.mockRejectedValueOnce(failure);

    await expect(service.sweepReceived()).rejects.toBe(failure);
    expect(captureUnexpected).toHaveBeenCalledExactlyOnceWith(failure);
    expect(processTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['SEPAY_BANK_RECONCILIATION_BATCH_SIZE', '501'],
    ['SEPAY_BANK_RECONCILIATION_MIN_AGE_SECONDS', '0'],
  ])('rejects invalid bounded configuration %s', (key, value) => {
    expect(() => fixture({ [key]: value })).toThrow(key);
  });
});
