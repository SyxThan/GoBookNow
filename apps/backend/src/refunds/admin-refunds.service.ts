import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction, AuditEntityType } from '../audit/audit.constants.js';
import { AuditService } from '../audit/audit.service.js';
import { PrismaService } from '../database/prisma/prisma.service.js';
import {
  BankTransactionStatus,
  PaymentAttemptMethod,
  PaymentStatus,
  Prisma,
  RefundKind,
  RefundStatus,
} from '../generated/prisma/client.js';
import {
  lockBankTransaction,
  validateBankMoney,
} from '../payments/sepay-bank-payment.service.js';
import type {
  CompleteRefundDto,
  CreateBankRefundDto,
  ListRefundsQuery,
  RefundSource,
} from './admin-refunds.dto.js';
import {
  RefundService,
  type RefundRecord,
  refundDetailsSelect,
  refundSelect,
} from './refund.service.js';

const bankRefundSelect = {
  ...refundDetailsSelect,
  bankTransactionId: true,
} as const satisfies Prisma.BankRefundSelect;
type BankRefundRecord = Prisma.BankRefundGetPayload<{
  select: typeof bankRefundSelect;
}>;
type AdminRefundRecord = RefundRecord | BankRefundRecord;

const activeRefundStates = [RefundStatus.PENDING, RefundStatus.SUCCEEDED];
const refundableBankStates = new Set<BankTransactionStatus>([
  BankTransactionStatus.UNMATCHED,
  BankTransactionStatus.AMOUNT_MISMATCH,
  BankTransactionStatus.LATE_PAYMENT,
  BankTransactionStatus.WRONG_ACCOUNT,
  BankTransactionStatus.MANUAL_REVIEW,
]);

function present(refund: AdminRefundRecord) {
  const bookingRefund = 'paymentId' in refund;
  return {
    id: refund.id,
    source: bookingRefund
      ? ('PAYMENT' as const)
      : ('BANK_TRANSACTION' as const),
    paymentId: bookingRefund ? refund.paymentId : null,
    bankTransactionId: bookingRefund ? null : refund.bankTransactionId,
    status: refund.status,
    kind: refund.kind,
    reason: refund.reason,
    reasonNote: refund.reasonNote,
    amount: refund.amount.toString(),
    currency: refund.currency,
    requestedAt: refund.requestedAt.toISOString(),
    approvedAt: refund.approvedAt?.toISOString() ?? null,
    approvedByUserId: refund.approvedByUserId,
    succeededAt: refund.succeededAt?.toISOString() ?? null,
    executedByUserId: refund.executedByUserId,
    transferReference: refund.transferReference,
    evidenceNote: refund.evidenceNote,
    cancelledAt: refund.cancelledAt?.toISOString() ?? null,
  };
}

function text(value: string | undefined, limit: number): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  if (normalized.length > limit || /[\p{Cc}\p{Cs}]/u.test(normalized)) {
    throw new BadRequestException({
      code: 'INVALID_REFUND_TEXT',
      message: 'Refund evidence and notes must be bounded printable text.',
    });
  }
  return normalized;
}

@Injectable()
export class AdminRefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refunds: RefundService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  async list({ source, status, page, limit }: ListRefundsQuery) {
    const where = { status };
    const paging = {
      where,
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }] as const,
      skip: (page - 1) * limit,
      take: limit,
    };
    const [items, total] =
      source === 'PAYMENT'
        ? await this.prisma.$transaction([
            this.prisma.refund.findMany({
              ...paging,
              orderBy: [...paging.orderBy],
              select: refundSelect,
            }),
            this.prisma.refund.count({ where }),
          ])
        : await this.prisma.$transaction([
            this.prisma.bankRefund.findMany({
              ...paging,
              orderBy: [...paging.orderBy],
              select: bankRefundSelect,
            }),
            this.prisma.bankRefund.count({ where }),
          ]);
    return {
      items: items.map(present),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async detail(source: RefundSource, id: string) {
    const refund =
      source === 'PAYMENT'
        ? await this.prisma.refund.findUnique({
            where: { id },
            select: refundSelect,
          })
        : await this.prisma.bankRefund.findUnique({
            where: { id },
            select: bankRefundSelect,
          });
    if (!refund) throw new NotFoundException('Refund not found');
    return present(refund);
  }

  async approve(source: RefundSource, id: string, actorUserId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const refund = await this.lockRefund(transaction, source, id);
      if (refund.status !== RefundStatus.CANCELLED && refund.approvedAt)
        return present(refund);
      if (refund.status !== RefundStatus.PENDING) throw this.notPending();

      await this.assertFunded(transaction, refund);
      const now = await this.databaseNow(transaction);
      const updated = await this.update(transaction, refund, {
        approvedAt: now,
        approvedByUserId: actorUserId,
      });
      await this.auditEvent(
        transaction,
        updated,
        actorUserId,
        AuditAction.REFUND_APPROVED,
      );
      return present(updated);
    });
  }

  async complete(
    source: RefundSource,
    id: string,
    actorUserId: string,
    input: CompleteRefundDto,
  ) {
    const transferReference = text(input.transferReference, 128);
    const evidenceNote = text(input.evidenceNote, 500);
    if (!transferReference) {
      throw new BadRequestException({
        code: 'REFUND_TRANSFER_EVIDENCE_REQUIRED',
        message: 'Provide the reference of the transfer already made.',
      });
    }

    return this.prisma.$transaction(async (transaction) => {
      const refund = await this.lockRefund(transaction, source, id);
      if (refund.status === RefundStatus.SUCCEEDED) {
        if (
          refund.transferReference === transferReference &&
          refund.evidenceNote === evidenceNote
        ) {
          return present(refund);
        }
        throw new ConflictException({
          code: 'REFUND_EVIDENCE_CONFLICT',
          message: 'This refund already has an immutable completion record.',
        });
      }
      if (refund.status !== RefundStatus.PENDING) throw this.notPending();
      if (!refund.approvedAt || !refund.approvedByUserId) {
        throw new ConflictException({
          code: 'REFUND_APPROVAL_REQUIRED',
          message: 'Approve the refund before recording a completed transfer.',
        });
      }

      await this.assertFunded(transaction, refund);
      const now = await this.databaseNow(transaction);
      const updated = await this.update(transaction, refund, {
        status: RefundStatus.SUCCEEDED,
        succeededAt: now,
        executedByUserId: actorUserId,
        transferReference,
        evidenceNote,
      });
      await this.auditEvent(
        transaction,
        updated,
        actorUserId,
        AuditAction.REFUND_TRANSFER_RECORDED,
      );
      return present(updated);
    });
  }

  async requestBankRefund(
    bankTransactionId: string,
    actorUserId: string,
    key: string | undefined,
    input: CreateBankRefundDto,
  ) {
    bankTransactionId = bankTransactionId.toLowerCase();
    const idempotencyKey = text(key, 128);
    if (!idempotencyKey) {
      throw new BadRequestException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key is required.',
      });
    }
    if (!/^[1-9][0-9]{0,18}$/.test(input.amount)) {
      throw new BadRequestException({
        code: 'INVALID_REFUND_AMOUNT',
        message: 'Refund amount must be a positive integer.',
      });
    }
    const amount = BigInt(input.amount);
    const reasonNote = text(input.reasonNote, 500);
    return this.prisma.$transaction(
      async (transaction) => {
        const replay = await transaction.bankRefund.findUnique({
          where: { idempotencyKey },
          select: bankRefundSelect,
        });
        if (replay)
          return this.resolveBankReplay(
            replay,
            bankTransactionId,
            amount,
            reasonNote,
          );

        await lockBankTransaction(transaction, bankTransactionId);
        const existing = await transaction.bankRefund.findUnique({
          where: { idempotencyKey },
          select: bankRefundSelect,
        });
        if (existing)
          return this.resolveBankReplay(
            existing,
            bankTransactionId,
            amount,
            reasonNote,
          );

        const funding = await this.bankFunding(
          transaction,
          bankTransactionId,
          true,
        );
        const remaining = funding.amount - funding.reserved;
        if (amount > remaining) {
          throw new ConflictException({
            code: 'REFUND_AMOUNT_EXCEEDS_REMAINING',
            message: 'Refund amount exceeds the remaining received balance.',
          });
        }
        const created = await transaction.bankRefund.createMany({
          data: {
            bankTransactionId,
            idempotencyKey,
            amount,
            reasonNote,
            currency: funding.currency,
            kind: amount === remaining ? RefundKind.FULL : RefundKind.PARTIAL,
          },
          skipDuplicates: true,
        });
        const refund = await transaction.bankRefund.findUniqueOrThrow({
          where: { idempotencyKey },
          select: bankRefundSelect,
        });
        if (created.count === 0)
          return this.resolveBankReplay(
            refund,
            bankTransactionId,
            amount,
            reasonNote,
          );

        await this.auditEvent(
          transaction,
          refund,
          actorUserId,
          AuditAction.BANK_REFUND_REQUESTED,
        );
        return present(refund);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  private resolveBankReplay(
    refund: BankRefundRecord,
    bankTransactionId: string,
    amount: bigint,
    reasonNote: string | null,
  ) {
    if (
      refund.bankTransactionId !== bankTransactionId ||
      refund.amount !== amount ||
      refund.reasonNote !== reasonNote
    ) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'Idempotency key belongs to a different refund request.',
      });
    }
    return present(refund);
  }

  private async lockRefund(
    transaction: Prisma.TransactionClient,
    source: RefundSource,
    id: string,
  ): Promise<AdminRefundRecord> {
    if (source === 'PAYMENT')
      return this.refunds.lockAndLoadRefund(transaction, id);

    const lookup = await transaction.bankRefund.findUnique({
      where: { id },
      select: { bankTransactionId: true },
    });
    if (!lookup) throw new NotFoundException('Refund not found');
    await lockBankTransaction(transaction, lookup.bankTransactionId);
    const rows = await transaction.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM bank_refunds
      WHERE id = ${id}::uuid FOR UPDATE
    `);
    if (!rows[0]) throw new NotFoundException('Refund not found');
    return transaction.bankRefund.findUniqueOrThrow({
      where: { id },
      select: bankRefundSelect,
    });
  }

  private async assertFunded(
    transaction: Prisma.TransactionClient,
    refund: AdminRefundRecord,
  ) {
    if ('paymentId' in refund) {
      const payment = await transaction.payment.findUniqueOrThrow({
        where: { id: refund.paymentId },
        select: { status: true, currency: true },
      });
      if (
        payment.status !== PaymentStatus.SUCCEEDED ||
        payment.currency !== refund.currency
      ) {
        throw new ConflictException({
          code: 'PAYMENT_NOT_REFUNDABLE',
          message: 'Payment has no refundable collected funds.',
        });
      }
      await this.refunds.getRefundSummary(refund.paymentId, transaction);
      return;
    }
    // The immutable receipt's account was verified when reserving this refund.
    // A subsequent account configuration rotation does not remove that funding.
    await this.bankFunding(transaction, refund.bankTransactionId, false);
  }

  private async bankFunding(
    transaction: Prisma.TransactionClient,
    id: string,
    verifyReceivingAccount: boolean,
  ) {
    const receipt =
      await transaction.paymentProviderTransaction.findUniqueOrThrow({
        where: { id },
        select: {
          provider: true,
          direction: true,
          status: true,
          appliedPaymentId: true,
          deliveryFingerprint: true,
          currency: true,
          amount: true,
          bankCode: true,
          accountNumber: true,
          subAccount: true,
          conflicts: { select: { bankTransactionId: true }, take: 1 },
          matchedAttempt: {
            select: { method: true, bankCode: true, bankAccountNumber: true },
          },
        },
      });
    const snapshot = receipt.matchedAttempt;
    const accountVerified =
      (snapshot?.method === PaymentAttemptMethod.BANK_QR &&
        snapshot.bankCode === receipt.bankCode &&
        snapshot.bankAccountNumber === receipt.accountNumber) ||
      this.config.get<string>('SEPAY_BANK_QR_ACCOUNT_NUMBER') ===
        receipt.accountNumber;
    if (
      validateBankMoney(receipt) ||
      receipt.appliedPaymentId !== null ||
      !refundableBankStates.has(receipt.status) ||
      receipt.conflicts.length > 0 ||
      receipt.currency !== 'VND' ||
      (verifyReceivingAccount && !accountVerified)
    ) {
      throw new ConflictException({
        code: 'BANK_TRANSACTION_NOT_REFUNDABLE',
        message:
          'Bank refunds require verified, unapplied incoming funds in the receiving account.',
      });
    }

    const total = await transaction.bankRefund.aggregate({
      where: { bankTransactionId: id, status: { in: activeRefundStates } },
      _sum: { amount: true },
    });
    const reserved = total._sum.amount ?? 0n;
    if (reserved > receipt.amount || reserved < 0n) {
      throw new ConflictException({
        code: 'REFUND_FINANCIAL_INVARIANT_VIOLATION',
        message: 'Stored refunds exceed the verified received balance.',
      });
    }
    return { amount: receipt.amount, currency: receipt.currency, reserved };
  }

  private update(
    transaction: Prisma.TransactionClient,
    refund: AdminRefundRecord,
    data: {
      status?: RefundStatus;
      approvedAt?: Date;
      approvedByUserId?: string;
      succeededAt?: Date;
      executedByUserId?: string;
      transferReference?: string;
      evidenceNote?: string | null;
    },
  ) {
    const where = { id: refund.id };
    return 'paymentId' in refund
      ? transaction.refund.update({ where, data, select: refundSelect })
      : transaction.bankRefund.update({
          where,
          data,
          select: bankRefundSelect,
        });
  }

  private auditEvent(
    transaction: Prisma.TransactionClient,
    refund: AdminRefundRecord,
    actorUserId: string,
    action: AuditAction,
  ) {
    const bookingRefund = 'paymentId' in refund;
    return this.audit.create(
      {
        actorUserId,
        action,
        entityType: bookingRefund
          ? AuditEntityType.REFUND
          : AuditEntityType.BANK_REFUND,
        entityId: refund.id,
        metadata: {
          amount: refund.amount.toString(),
          currency: refund.currency,
          ...(bookingRefund
            ? { paymentId: refund.paymentId }
            : { bankTransactionId: refund.bankTransactionId }),
        },
      },
      transaction,
    );
  }

  private async databaseNow(
    transaction: Prisma.TransactionClient,
  ): Promise<Date> {
    const [clock] = await transaction.$queryRaw<
      { now: Date }[]
    >`SELECT clock_timestamp() AS "now"`;
    if (!clock) throw new Error('Failed to read database time');
    return clock.now;
  }

  private notPending() {
    return new ConflictException({
      code: 'INVALID_REFUND_TRANSITION',
      message: 'Refund is not pending.',
    });
  }
}
