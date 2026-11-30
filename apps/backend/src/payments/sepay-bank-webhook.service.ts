import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma/prisma.service.js';
import {
  BankTransactionDirection,
  BankTransactionStatus,
  PaymentProvider,
  Prisma,
} from '../generated/prisma/client.js';
import { logger } from '../observability/logger.js';
import {
  lockBankTransaction,
  SepayBankPaymentService,
} from './sepay-bank-payment.service.js';
import type { SepayBankTransaction } from './sepay-bank-transaction.normalizer.js';

type IntakeResult = {
  outcome: 'received' | 'duplicate' | 'conflict';
  bankTransactionId: string;
};

@Injectable()
export class SepayBankWebhookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: SepayBankPaymentService,
  ) {}

  async ingest(event: SepayBankTransaction): Promise<void> {
    const identity = {
      provider: PaymentProvider.SEPAY,
      providerTransactionId: event.providerTransactionId,
    };
    const result = await this.prisma.$transaction<IntakeResult>(
      async (transaction) => {
        const { count } =
          await transaction.paymentProviderTransaction.createMany({
            data: {
              ...identity,
              direction: event.direction,
              bankCode: event.bankCode,
              accountNumber: event.accountNumber,
              subAccount: event.subAccount,
              amount: event.amount,
              currency: 'VND',
              bankReference: event.bankReference,
              paymentCode: event.paymentCode,
              transferContent: event.transferContent,
              transactedAt: event.transactedAt,
              deliveryFingerprint: event.deliveryFingerprint,
              status:
                event.direction === BankTransactionDirection.OUT
                  ? BankTransactionStatus.WRONG_DIRECTION
                  : BankTransactionStatus.RECEIVED,
            },
            skipDuplicates: true,
          });
        const canonical =
          await transaction.paymentProviderTransaction.findUniqueOrThrow({
            where: { provider_providerTransactionId: identity },
            select: { id: true, deliveryFingerprint: true },
          });
        const bankTransactionId = canonical.id;
        if (count === 1) return { outcome: 'received', bankTransactionId };
        if (canonical.deliveryFingerprint === event.deliveryFingerprint) {
          return { outcome: 'duplicate', bankTransactionId };
        }

        // The first assertion remains canonical. Old rows without a fingerprint
        // also need review because their exact delivery cannot be verified.
        await lockBankTransaction(transaction, bankTransactionId);
        const conflict =
          await transaction.paymentProviderTransactionConflict.createMany({
            data: {
              bankTransactionId,
              deliveryFingerprint: event.deliveryFingerprint,
              facts: {
                direction: event.direction,
                amount: event.amount.toString(),
                currency: 'VND',
              },
            },
            skipDuplicates: true,
          });
        return {
          outcome: conflict.count === 1 ? 'conflict' : 'duplicate',
          bankTransactionId,
        };
      },
      // After a concurrent insert wins the unique key, the next statement sees it.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    logger.emit(
      result.outcome === 'conflict' ? 'warn' : 'info',
      `payment.bank_webhook.${result.outcome}`,
      { bankTransactionId: result.bankTransactionId },
    );

    // The ledger commit survives processing failure. Exact replay resumes RECEIVED work.
    await this.payments.processTransaction(result.bankTransactionId);
  }
}
