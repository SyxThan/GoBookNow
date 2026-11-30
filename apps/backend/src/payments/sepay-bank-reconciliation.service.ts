import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma/prisma.service.js';
import {
  BankTransactionStatus,
  PaymentProvider,
  Prisma,
} from '../generated/prisma/client.js';
import { jobContext } from '../observability/context.js';
import { logger, safeErrorName } from '../observability/logger.js';
import { captureUnexpected } from '../observability/sentry.js';
import { SepayBankPaymentService } from './sepay-bank-payment.service.js';

type Cursor = { id: string; receivedAt: Date };

export type SepayBankReconciliationResult = Readonly<{
  candidateCount: number;
  attemptedCount: number;
  failedCount: number;
  batchSize: number;
  durationMs: number;
}>;

export function readBankReconciliationInteger(
  config: ConfigService,
  key: string,
  fallback: number,
  maximum: number,
): number {
  const configured = config.get<string>(key);
  const value = configured === undefined ? fallback : Number(configured);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${key} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

@Injectable()
export class SepayBankReconciliationService {
  private readonly batchSize: number;
  private readonly minAgeMs: number;
  private cursor?: Cursor;

  constructor(
    private readonly prisma: PrismaService,
    private readonly bankPayments: SepayBankPaymentService,
    config: ConfigService,
  ) {
    this.batchSize = readBankReconciliationInteger(
      config,
      'SEPAY_BANK_RECONCILIATION_BATCH_SIZE',
      20,
      500,
    );
    this.minAgeMs =
      readBankReconciliationInteger(
        config,
        'SEPAY_BANK_RECONCILIATION_MIN_AGE_SECONDS',
        30,
        86_400,
      ) * 1_000;
  }

  sweepReceived(): Promise<SepayBankReconciliationResult> {
    return jobContext('payment.bank_reconciliation', async () => {
      try {
        return await this.runSweep();
      } catch (error) {
        captureUnexpected(error);
        logger.emit('error', 'payment.bank_reconciliation.failed', {
          errorCode: safeErrorName(error),
        });
        throw error;
      }
    });
  }

  private async runSweep(): Promise<SepayBankReconciliationResult> {
    const startedAt = performance.now();
    const candidates = await this.discoverCandidates(this.cursor);

    let failedCount = 0;
    for (const candidate of candidates) {
      const succeeded = await jobContext(
        'payment.bank_reconciliation.item',
        async () => {
          try {
            await this.bankPayments.processTransaction(candidate.id);
            return true;
          } catch (error) {
            captureUnexpected(error);
            logger.emit('error', 'payment.bank_reconciliation.item_failed', {
              bankTransactionId: candidate.id,
              errorCode: safeErrorName(error),
            });
            return false;
          }
        },
      );
      if (!succeeded) failedCount += 1;
    }

    // Advance over failures so an old problematic row cannot keep the rest of
    // the queue behind it. Revisit the oldest rows after reaching the end.
    this.cursor =
      candidates.length === this.batchSize ? candidates.at(-1) : undefined;
    const result = {
      candidateCount: candidates.length,
      attemptedCount: candidates.length,
      failedCount,
      batchSize: this.batchSize,
      durationMs: Math.round(performance.now() - startedAt),
    };
    logger.emit(
      failedCount ? 'warn' : 'info',
      'payment.bank_reconciliation.completed',
      result,
    );
    return result;
  }

  private discoverCandidates(cursor?: Cursor): Promise<Cursor[]> {
    // End the bounded read transaction before starting any settlement.
    return this.prisma.$transaction(
      async (transaction) => {
        await transaction.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
        await transaction.$executeRaw(
          Prisma.sql`SET LOCAL statement_timeout = '5s'`,
        );
        const [clock] = await transaction.$queryRaw<
          { now: Date }[]
        >`SELECT clock_timestamp() AS "now"`;
        if (!clock) throw new Error('Failed to read database time');
        const cutoff = new Date(clock.now.getTime() - this.minAgeMs);
        const candidates = await this.findCandidates(
          transaction,
          cutoff,
          cursor,
        );
        return cursor && candidates.length === 0
          ? this.findCandidates(transaction, cutoff)
          : candidates;
      },
      { maxWait: 2_000, timeout: 10_000 },
    );
  }

  private findCandidates(
    transaction: Pick<Prisma.TransactionClient, 'paymentProviderTransaction'>,
    cutoff: Date,
    cursor?: Cursor,
  ): Promise<Cursor[]> {
    const where: Prisma.PaymentProviderTransactionWhereInput = {
      provider: PaymentProvider.SEPAY,
      status: BankTransactionStatus.RECEIVED,
      receivedAt: { lte: cutoff },
      ...(cursor && {
        OR: [
          { receivedAt: { gt: cursor.receivedAt } },
          { receivedAt: cursor.receivedAt, id: { gt: cursor.id } },
        ],
      }),
    };
    // Settlement must acquire the aggregate before its ledger lock.
    return transaction.paymentProviderTransaction.findMany({
      where,
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: this.batchSize,
      select: { id: true, receivedAt: true },
    });
  }
}
