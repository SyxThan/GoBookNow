import type { PrismaService } from '../database/prisma/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { logger } from '../observability/logger.js';
import type { SepayBankTransaction } from './sepay-bank-transaction.normalizer.js';
import { SepayBankWebhookService } from './sepay-bank-webhook.service.js';

const bankTransactionId = '11111111-1111-4111-8111-111111111111';
const fingerprint = 'a'.repeat(64);
const event: SepayBankTransaction = {
  providerTransactionId: '9007199254740993',
  direction: 'IN',
  bankCode: 'TPBank',
  accountNumber: '000000001',
  subAccount: '0001',
  amount: 250_000n,
  bankReference: 'BANK-REFERENCE',
  paymentCode: 'GBQAAAAAAAAAAAAAAAAAAAA',
  transferContent: 'GBQAAAAAAAAAAAAAAAAAAAA',
  transactedAt: new Date('2026-11-30T01:00:00.000Z'),
  deliveryFingerprint: fingerprint,
};

function setup({
  initialInsertCount = 1,
  canonicalFingerprint = fingerprint,
  conflictInsertCount = 1,
}: {
  initialInsertCount?: number;
  canonicalFingerprint?: string | null;
  conflictInsertCount?: number;
} = {}) {
  const transaction = {
    paymentProviderTransaction: {
      createMany: vi.fn().mockResolvedValue({ count: initialInsertCount }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: bankTransactionId,
        deliveryFingerprint: canonicalFingerprint,
      }),
    },
    paymentProviderTransactionConflict: {
      createMany: vi.fn().mockResolvedValue({ count: conflictInsertCount }),
    },
  };
  const databaseTransaction = vi.fn(
    async (work: (tx: typeof transaction) => Promise<unknown>) =>
      work(transaction),
  );
  const prisma = {
    $transaction: databaseTransaction,
  } as unknown as PrismaService;
  return {
    service: new SepayBankWebhookService(prisma),
    transaction,
    databaseTransaction,
    emit: vi.spyOn(logger, 'emit').mockImplementation(() => undefined),
  };
}

describe('SepayBankWebhookService', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['IN', 'RECEIVED'],
    ['OUT', 'WRONG_DIRECTION'],
  ] as const)(
    'persists %s as %s and logs only the ledger ID',
    async (direction, status) => {
      const { service, transaction, databaseTransaction, emit } = setup();

      await service.ingest({ ...event, direction });

      expect(databaseTransaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      });
      expect(
        transaction.paymentProviderTransaction.createMany,
      ).toHaveBeenCalledWith({
        data: {
          ...event,
          direction,
          status,
          provider: 'SEPAY',
          currency: 'VND',
        },
        skipDuplicates: true,
      });
      expect(
        transaction.paymentProviderTransaction.findUniqueOrThrow,
      ).toHaveBeenCalledWith({
        where: {
          provider_providerTransactionId: {
            provider: 'SEPAY',
            providerTransactionId: event.providerTransactionId,
          },
        },
        select: { id: true, deliveryFingerprint: true },
      });
      expect(
        transaction.paymentProviderTransactionConflict.createMany,
      ).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledWith(
        'info',
        'payment.bank_webhook.received',
        { bankTransactionId },
      );
    },
  );

  it('recognizes an exact replay without creating a conflict', async () => {
    const { service, transaction, emit } = setup({ initialInsertCount: 0 });

    await service.ingest(event);

    expect(
      transaction.paymentProviderTransactionConflict.createMany,
    ).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      'info',
      'payment.bank_webhook.duplicate',
      { bankTransactionId },
    );
  });

  it.each(['b'.repeat(64), null])(
    'keeps the original and writes allowlisted conflict facts when the prior fingerprint is %s',
    async (canonicalFingerprint) => {
      const { service, transaction, emit } = setup({
        initialInsertCount: 0,
        canonicalFingerprint,
      });

      await service.ingest(event);

      expect(
        transaction.paymentProviderTransactionConflict.createMany,
      ).toHaveBeenCalledWith({
        data: {
          bankTransactionId,
          deliveryFingerprint: event.deliveryFingerprint,
          facts: { direction: 'IN', amount: '250000', currency: 'VND' },
        },
        skipDuplicates: true,
      });
      expect(emit).toHaveBeenCalledWith(
        'warn',
        'payment.bank_webhook.conflict',
        { bankTransactionId },
      );
    },
  );

  it('treats another delivery of the same stored conflict as a duplicate', async () => {
    const { service, emit } = setup({
      initialInsertCount: 0,
      canonicalFingerprint: 'b'.repeat(64),
      conflictInsertCount: 0,
    });

    await service.ingest(event);

    expect(emit).toHaveBeenCalledWith(
      'info',
      'payment.bank_webhook.duplicate',
      { bankTransactionId },
    );
  });

  it('propagates a failure to persist conflict evidence', async () => {
    const { service, transaction, emit } = setup({
      initialInsertCount: 0,
      canonicalFingerprint: null,
    });
    const failure = new Error('Conflict insert failed');
    transaction.paymentProviderTransactionConflict.createMany.mockRejectedValueOnce(
      failure,
    );

    await expect(service.ingest(event)).rejects.toBe(failure);
    expect(emit).not.toHaveBeenCalled();
  });

  it('propagates a commit failure without reporting a successful ingestion', async () => {
    const { service, transaction, databaseTransaction, emit } = setup();
    const failure = new Error('Database commit failed');
    databaseTransaction.mockImplementationOnce(async (work) => {
      await work(transaction);
      throw failure;
    });

    await expect(service.ingest(event)).rejects.toBe(failure);
    expect(emit).not.toHaveBeenCalled();
  });
});
