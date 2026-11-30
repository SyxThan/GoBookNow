import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditAction, AuditEntityType } from '../audit/audit.constants.js';
import { AuditService } from '../audit/audit.service.js';
import { CapacityService } from '../bookings/capacity.service.js';
import { PrismaService } from '../database/prisma/prisma.service.js';
import {
  BankTransactionDirection,
  BankTransactionStatus,
  BookingStatus,
  PaymentAttemptMethod,
  PaymentAttemptStatus,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  RefundStatus,
  ReservationStatus,
  SlotStatus,
  VoucherClaimStatus,
} from '../generated/prisma/client.js';
import { bindContext } from '../observability/context.js';
import { logger } from '../observability/logger.js';
import { TicketService } from '../tickets/ticket.service.js';
import {
  canManuallyMatchBankStatus,
  isCurrentBankResolution,
  latestBankResolution,
  redactReconciliationReason,
} from './bank-reconciliation-policy.js';
import { lockBookingPaymentEntitlements } from './payment-entitlement-locks.js';
import { SEPAY_BANK_QR_BANK_CODE } from './providers/sepay/sepay-bank-qr.provider.js';

const BANK_REFERENCE = /^GBQ[A-F0-9]{20}$/;

const ledgerSelect = {
  id: true,
  status: true,
  matchingReason: true,
  matchedAttemptId: true,
  appliedPaymentId: true,
  provider: true,
  direction: true,
  bankCode: true,
  accountNumber: true,
  subAccount: true,
  amount: true,
  currency: true,
  paymentCode: true,
  transferContent: true,
  transactedAt: true,
  deliveryFingerprint: true,
} as const satisfies Prisma.PaymentProviderTransactionSelect;

const candidateSelect = {
  id: true,
  paymentId: true,
  payment: { select: { bookingId: true } },
} as const satisfies Prisma.PaymentAttemptSelect;

const reservedBankRefund = {
  where: { status: { in: [RefundStatus.PENDING, RefundStatus.SUCCEEDED] } },
  select: { id: true },
  take: 1,
} satisfies Prisma.BankRefundFindManyArgs;

const attemptSelect = {
  id: true,
  provider: true,
  providerTransactionId: true,
  method: true,
  status: true,
  merchantReference: true,
  amount: true,
  currency: true,
  bankCode: true,
  bankAccountNumber: true,
  expiresAt: true,
  payment: {
    select: {
      id: true,
      status: true,
      amount: true,
      currency: true,
      appliedBankTransaction: { select: { id: true } },
      booking: {
        select: {
          id: true,
          status: true,
          expiresAt: true,
          totalAmount: true,
          currency: true,
          voucherId: true,
          voucherClaim: {
            select: {
              id: true,
              voucherId: true,
              status: true,
              expiresAt: true,
            },
          },
          items: {
            select: {
              slotId: true,
              serviceId: true,
              quantity: true,
              slotStartAtSnapshot: true,
              slotEndAtSnapshot: true,
              slot: {
                select: {
                  id: true,
                  serviceId: true,
                  startAt: true,
                  endAt: true,
                  capacity: true,
                  status: true,
                  deletedAt: true,
                },
              },
              reservation: {
                select: {
                  id: true,
                  slotId: true,
                  quantity: true,
                  status: true,
                  expiresAt: true,
                },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.PaymentAttemptSelect;

type Ledger = Prisma.PaymentProviderTransactionGetPayload<{
  select: typeof ledgerSelect;
}>;
type Candidate = Prisma.PaymentAttemptGetPayload<{
  select: typeof candidateSelect;
}>;
type Attempt = Prisma.PaymentAttemptGetPayload<{
  select: typeof attemptSelect;
}>;
type LockedRow = { id: string };
type ExceptionOutcome = {
  status: Exclude<BankTransactionStatus, 'MATCHED' | 'RECEIVED'>;
  reason: string;
};
type LedgerOutcome = (
  | ExceptionOutcome
  | {
      status: typeof BankTransactionStatus.MATCHED;
      reason?: never;
      appliedPaymentId: string;
      ticketCount: number;
    }
) & {
  matchedAttemptId?: string;
  bookingId?: string;
  paymentId?: string;
};

export async function lockBankTransaction(
  transaction: Pick<Prisma.TransactionClient, '$queryRaw'>,
  bankTransactionId: string,
): Promise<void> {
  const rows = await transaction.$queryRaw<LockedRow[]>(Prisma.sql`
    SELECT "id" FROM "payment_provider_transactions"
    WHERE "id" = ${bankTransactionId}::uuid FOR UPDATE
  `);
  if (rows.length !== 1) {
    throw new NotFoundException({
      code: 'BANK_TRANSACTION_NOT_FOUND',
      message: 'Bank transaction not found.',
    });
  }
}

export function validateBankMoney(
  ledger: Pick<
    Ledger,
    'direction' | 'bankCode' | 'subAccount' | 'deliveryFingerprint' | 'provider'
  >,
): ExceptionOutcome | undefined {
  if (ledger.direction !== BankTransactionDirection.IN) {
    return {
      status: BankTransactionStatus.WRONG_DIRECTION,
      reason: 'WRONG_DIRECTION',
    };
  }
  if (
    ledger.bankCode !== SEPAY_BANK_QR_BANK_CODE ||
    ledger.subAccount !== null
  ) {
    return {
      status: BankTransactionStatus.WRONG_ACCOUNT,
      reason: 'RECEIVING_ACCOUNT_MISMATCH',
    };
  }
  if (
    ledger.deliveryFingerprint === null ||
    ledger.provider !== PaymentProvider.SEPAY
  ) {
    return {
      status: BankTransactionStatus.MANUAL_REVIEW,
      reason: 'UNVERIFIED_BANK_TRANSACTION',
    };
  }
}

function resolveReference(
  ledger: Ledger,
): { reference: string } | ExceptionOutcome {
  const failure = validateBankMoney(ledger);
  if (failure) return failure;

  const references = [
    ...new Set(
      ledger.transferContent
        ?.split(' ')
        .filter((token) => BANK_REFERENCE.test(token)),
    ),
  ];
  if (references.length > 1) {
    return {
      status: BankTransactionStatus.MANUAL_REVIEW,
      reason: 'AMBIGUOUS_REFERENCE',
    };
  }
  const contentReference = references[0];
  if (
    ledger.paymentCode &&
    contentReference &&
    ledger.paymentCode !== contentReference
  ) {
    return {
      status: BankTransactionStatus.MANUAL_REVIEW,
      reason: 'REFERENCE_CONFLICT',
    };
  }
  const reference = ledger.paymentCode ?? contentReference;
  return reference && BANK_REFERENCE.test(reference)
    ? { reference }
    : { status: BankTransactionStatus.UNMATCHED, reason: 'REFERENCE_MISSING' };
}

@Injectable()
export class SepayBankPaymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly capacity: CapacityService,
    private readonly tickets: TicketService,
    private readonly audit: AuditService,
  ) {}

  async processTransaction(bankTransactionId: string): Promise<void> {
    const outcome = await this.prisma.$transaction(
      (transaction) =>
        this.processInTransaction(transaction, bankTransactionId),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    if (!outcome) return;

    bindContext({ bookingId: outcome.bookingId, paymentId: outcome.paymentId });
    logger.emit('info', 'payment.bank_settlement.processed', {
      bankTransactionId,
      attemptId: outcome.matchedAttemptId,
      status: outcome.status,
      reason: outcome.reason,
      ticketCount: 'ticketCount' in outcome ? outcome.ticketCount : undefined,
    });
  }

  async applyManually(
    bankTransactionId: string,
    attemptId: string,
    actorUserId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(
      (transaction) =>
        this.applyManuallyInTransaction(
          transaction,
          bankTransactionId,
          attemptId,
          actorUserId,
          reason,
        ),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  private async applyManuallyInTransaction(
    transaction: Prisma.TransactionClient,
    bankTransactionId: string,
    attemptId: string,
    actorUserId: string,
    reason: string,
  ): Promise<void> {
    const candidate = await transaction.paymentAttempt.findUnique({
      where: { id: attemptId, method: PaymentAttemptMethod.BANK_QR },
      select: candidateSelect,
    });
    if (!candidate)
      throw new NotFoundException({
        code: 'BANK_QR_ATTEMPT_NOT_FOUND',
        message: 'Bank QR attempt not found.',
      });

    const reservationIds = await this.lockAggregate(transaction, candidate);
    await lockBankTransaction(transaction, bankTransactionId);
    const ledger =
      await transaction.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: bankTransactionId },
        select: {
          ...ledgerSelect,
          bankRefunds: reservedBankRefund,
          _count: { select: { conflicts: true } },
        },
      });
    if (ledger.status === BankTransactionStatus.MATCHED) {
      if (
        ledger.matchedAttemptId === candidate.id &&
        ledger.appliedPaymentId === candidate.paymentId
      )
        return;
      throw this.manualConflict('BANK_TRANSACTION_ALREADY_APPLIED');
    }
    if (!canManuallyMatchBankStatus(ledger.status)) {
      throw this.manualConflict('BANK_TRANSACTION_NOT_MATCHABLE');
    }
    if (ledger._count.conflicts > 0) {
      throw this.manualConflict('BANK_TRANSACTION_DELIVERY_CONFLICT');
    }
    if (ledger.bankRefunds.length > 0)
      throw this.manualConflict('BANK_REFUND_RESERVED');
    const previousResolution = await latestBankResolution(
      transaction,
      bankTransactionId,
    );
    if (
      isCurrentBankResolution(
        previousResolution?.metadata,
        ledger._count.conflicts,
      )
    ) {
      throw this.manualConflict('BANK_TRANSACTION_REVIEW_RESOLVED');
    }
    const invalidMoney = validateBankMoney(ledger);
    if (invalidMoney) throw this.manualConflict(invalidMoney.reason);

    const now = await this.databaseNow(transaction);
    const outcome = await this.settle(
      transaction,
      ledger,
      candidate.id,
      undefined,
      reservationIds,
      now,
    );
    if (outcome.status !== BankTransactionStatus.MATCHED)
      throw this.manualConflict(outcome.reason);
    await this.writeOutcome(transaction, ledger, outcome, now, 'MANUAL_MATCH');
    await this.audit.create(
      {
        actorUserId,
        action: AuditAction.BANK_TRANSACTION_MATCHED,
        entityType: AuditEntityType.BANK_TRANSACTION,
        entityId: bankTransactionId,
        metadata: {
          reason: redactReconciliationReason(
            reason,
            ledger.accountNumber,
            ledger.subAccount,
          ),
          attemptId,
          paymentId: candidate.paymentId,
          bookingId: candidate.payment.bookingId,
          previousStatus: ledger.status,
          previousReason: ledger.matchingReason,
          conflictCount: ledger._count.conflicts,
        },
      },
      transaction,
    );
  }

  private manualConflict(code: string): ConflictException {
    return new ConflictException({
      code,
      message: 'Bank transaction cannot be applied to this attempt.',
    });
  }

  private async processInTransaction(
    transaction: Prisma.TransactionClient,
    bankTransactionId: string,
  ): Promise<LedgerOutcome | undefined> {
    const where = { id: bankTransactionId };
    const ledger =
      await transaction.paymentProviderTransaction.findUniqueOrThrow({
        where,
        select: ledgerSelect,
      });
    if (ledger.status !== BankTransactionStatus.RECEIVED) return;

    // Bank money facts are immutable. Use them to find the aggregate before taking its locks.
    const reference = resolveReference(ledger);
    const candidate =
      'reference' in reference
        ? await transaction.paymentAttempt.findUnique({
            where: {
              merchantReference: reference.reference,
              method: PaymentAttemptMethod.BANK_QR,
            },
            select: candidateSelect,
          })
        : null;
    const reservationIds = candidate
      ? await this.lockAggregate(transaction, candidate)
      : [];

    // Ingestion also locks this row before persisting a conflicting assertion.
    await lockBankTransaction(transaction, bankTransactionId);
    const current =
      await transaction.paymentProviderTransaction.findUniqueOrThrow({
        where,
        select: {
          status: true,
          conflicts: { select: { receivedAt: true }, take: 1 },
          bankRefunds: reservedBankRefund,
        },
      });
    if (current.status !== BankTransactionStatus.RECEIVED) return;

    const now = await this.databaseNow(transaction);

    let outcome: LedgerOutcome;
    if (current.conflicts.length > 0) {
      outcome = {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'DELIVERY_CONFLICT',
      };
    } else if (current.bankRefunds.length > 0) {
      outcome = {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'BANK_REFUND_RESERVED',
      };
    } else if (!('reference' in reference)) {
      outcome = reference;
    } else if (!candidate) {
      outcome = {
        status: BankTransactionStatus.UNMATCHED,
        reason: 'REFERENCE_NOT_FOUND',
      };
    } else {
      outcome = await this.settle(
        transaction,
        ledger,
        candidate.id,
        reference.reference,
        reservationIds,
        now,
      );
    }

    await this.writeOutcome(transaction, ledger, outcome, now);
    return outcome;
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

  private async writeOutcome(
    transaction: Prisma.TransactionClient,
    ledger: Pick<Ledger, 'id' | 'status'>,
    outcome: LedgerOutcome,
    now: Date,
    manualReason?: 'MANUAL_MATCH',
  ): Promise<void> {
    const write = await transaction.paymentProviderTransaction.updateMany({
      where: { id: ledger.id, status: ledger.status },
      data: {
        status: outcome.status,
        matchingReason: manualReason ?? outcome.reason,
        matchedAttemptId: outcome.matchedAttemptId,
        appliedPaymentId:
          'appliedPaymentId' in outcome ? outcome.appliedPaymentId : undefined,
        processedAt: now,
      },
    });
    if (write.count !== 1)
      throw new Error('Bank transaction changed during settlement');
  }

  private async lockAggregate(
    transaction: Prisma.TransactionClient,
    candidate: Candidate,
  ): Promise<string[]> {
    const bookingId = candidate.payment.bookingId;
    const booking = await transaction.$queryRaw<LockedRow[]>(Prisma.sql`
      SELECT "id" FROM "bookings" WHERE "id" = ${bookingId}::uuid FOR UPDATE
    `);
    const payment = await transaction.$queryRaw<LockedRow[]>(Prisma.sql`
      SELECT "id" FROM "payments" WHERE "id" = ${candidate.paymentId}::uuid
      AND "booking_id" = ${bookingId}::uuid FOR UPDATE
    `);
    const attempt = await transaction.$queryRaw<LockedRow[]>(Prisma.sql`
      SELECT "id" FROM "payment_attempts" WHERE "id" = ${candidate.id}::uuid
      AND "payment_id" = ${candidate.paymentId}::uuid FOR UPDATE
    `);
    if (!booking[0] || !payment[0] || !attempt[0]) {
      throw new Error(
        'Bank settlement aggregate changed while acquiring locks',
      );
    }
    return lockBookingPaymentEntitlements(transaction, bookingId);
  }

  private async settle(
    transaction: Prisma.TransactionClient,
    ledger: Ledger,
    attemptId: string,
    reference: string | undefined,
    reservationIds: string[],
    now: Date,
  ): Promise<LedgerOutcome> {
    const attempt = await transaction.paymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
      select: attemptSelect,
    });
    const {
      payment,
      payment: { booking },
    } = attempt;
    const linkage = {
      matchedAttemptId: attempt.id,
      paymentId: payment.id,
      bookingId: booking.id,
    };
    const failure = this.validateAttempt(
      ledger,
      attempt,
      reference,
      reservationIds,
      now,
    );
    if (failure) return { ...linkage, ...failure };

    const slots = [...new Set(booking.items.map(({ slotId }) => slotId))];
    const consumed = await this.capacity.calculateConsumedCapacity(
      transaction,
      slots,
      now,
    );
    if (
      booking.items.some(
        ({ slot }) => (consumed.get(slot.id) ?? 0) > slot.capacity,
      )
    ) {
      return {
        ...linkage,
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'CAPACITY_UNAVAILABLE',
      };
    }

    await this.confirm(transaction, attempt, reservationIds, now);
    const tickets = await this.tickets.issueTicketsForBooking(
      booking.id,
      transaction,
    );
    return {
      ...linkage,
      status: BankTransactionStatus.MATCHED,
      appliedPaymentId: payment.id,
      ticketCount: tickets.length,
    };
  }

  private validateAttempt(
    ledger: Ledger,
    attempt: Attempt,
    reference: string | undefined,
    reservationIds: string[],
    now: Date,
  ): ExceptionOutcome | undefined {
    const {
      payment,
      payment: { booking },
    } = attempt;
    if (
      !BANK_REFERENCE.test(attempt.merchantReference) ||
      (reference !== undefined && attempt.merchantReference !== reference)
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'REFERENCE_CHANGED',
      };
    }
    if (
      attempt.method !== PaymentAttemptMethod.BANK_QR ||
      attempt.provider !== ledger.provider ||
      attempt.providerTransactionId !== null
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'ATTEMPT_METHOD_MISMATCH',
      };
    }
    if (
      attempt.bankCode !== ledger.bankCode ||
      attempt.bankAccountNumber !== ledger.accountNumber
    ) {
      return {
        status: BankTransactionStatus.WRONG_ACCOUNT,
        reason: 'RECEIVING_ACCOUNT_MISMATCH',
      };
    }
    if (
      ledger.currency !== 'VND' ||
      attempt.currency !== ledger.currency ||
      payment.currency !== ledger.currency ||
      booking.currency !== ledger.currency
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'CURRENCY_MISMATCH',
      };
    }
    if (
      attempt.amount !== ledger.amount ||
      payment.amount !== ledger.amount ||
      booking.totalAmount !== ledger.amount
    ) {
      return {
        status: BankTransactionStatus.AMOUNT_MISMATCH,
        reason: 'AMOUNT_MISMATCH',
      };
    }
    if (
      payment.appliedBankTransaction ||
      payment.status === PaymentStatus.SUCCEEDED ||
      booking.status === BookingStatus.CONFIRMED
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'PAYMENT_ALREADY_APPLIED',
      };
    }
    if (
      booking.status === BookingStatus.EXPIRED ||
      attempt.status === PaymentAttemptStatus.EXPIRED ||
      (booking.expiresAt !== null &&
        (booking.expiresAt <= now ||
          booking.expiresAt <= ledger.transactedAt)) ||
      (attempt.expiresAt !== null &&
        (attempt.expiresAt <= now ||
          attempt.expiresAt <= ledger.transactedAt)) ||
      booking.items.some(
        ({ reservation }) =>
          reservation?.status === ReservationStatus.EXPIRED ||
          (reservation?.expiresAt != null &&
            (reservation.expiresAt <= now ||
              reservation.expiresAt <= ledger.transactedAt)),
      )
    ) {
      return {
        status: BankTransactionStatus.LATE_PAYMENT,
        reason: 'HOLD_EXPIRED',
      };
    }
    if (
      booking.status !== BookingStatus.PENDING_PAYMENT ||
      !booking.expiresAt ||
      payment.status !== PaymentStatus.PENDING ||
      attempt.status !== PaymentAttemptStatus.PENDING ||
      !attempt.expiresAt
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'BOOKING_NOT_PAYABLE',
      };
    }

    const lockedReservations = new Set(reservationIds);
    if (
      booking.items.length === 0 ||
      lockedReservations.size !== booking.items.length ||
      booking.items.some(
        ({
          reservation,
          slotId,
          serviceId,
          quantity,
          slot,
          slotStartAtSnapshot,
          slotEndAtSnapshot,
        }) =>
          !reservation ||
          !lockedReservations.has(reservation.id) ||
          reservation.status !== ReservationStatus.HELD ||
          !reservation.expiresAt ||
          reservation.slotId !== slotId ||
          reservation.quantity !== quantity ||
          slot.serviceId !== serviceId ||
          slot.status === SlotStatus.CANCELLED ||
          slot.deletedAt !== null ||
          slot.startAt.getTime() !== slotStartAtSnapshot.getTime() ||
          slot.endAt.getTime() !== slotEndAtSnapshot.getTime(),
      )
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'RESERVATION_MISMATCH',
      };
    }

    const claim = booking.voucherClaim;
    if (
      booking.voucherId
        ? !claim ||
          claim.voucherId !== booking.voucherId ||
          claim.status !== VoucherClaimStatus.RESERVED ||
          claim.expiresAt <= now ||
          claim.expiresAt <= ledger.transactedAt
        : claim !== null
    ) {
      return {
        status: BankTransactionStatus.MANUAL_REVIEW,
        reason: 'VOUCHER_CLAIM_INVALID',
      };
    }
  }

  private async confirm(
    transaction: Prisma.TransactionClient,
    attempt: Attempt,
    reservationIds: string[],
    now: Date,
  ): Promise<void> {
    const {
      payment,
      payment: { booking },
    } = attempt;
    const attemptWrite = await transaction.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        status: PaymentAttemptStatus.PENDING,
        expiresAt: { gt: now },
      },
      data: { status: PaymentAttemptStatus.SUCCEEDED, succeededAt: now },
    });
    const paymentWrite = await transaction.payment.updateMany({
      where: { id: payment.id, status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.SUCCEEDED, succeededAt: now },
    });
    const bookingWrite = await transaction.booking.updateMany({
      where: {
        id: booking.id,
        status: BookingStatus.PENDING_PAYMENT,
        expiresAt: { gt: now },
      },
      data: { status: BookingStatus.CONFIRMED, confirmedAt: now },
    });
    const reservationWrite = await transaction.reservation.updateMany({
      where: {
        id: { in: reservationIds },
        status: ReservationStatus.HELD,
        expiresAt: { gt: now },
      },
      data: { status: ReservationStatus.CONFIRMED, confirmedAt: now },
    });
    if (
      attemptWrite.count !== 1 ||
      paymentWrite.count !== 1 ||
      bookingWrite.count !== 1 ||
      reservationWrite.count !== reservationIds.length
    ) {
      throw new Error('Bank payment aggregate changed during confirmation');
    }
    if (booking.voucherClaim) {
      const claimWrite = await transaction.voucherClaim.updateMany({
        where: {
          id: booking.voucherClaim.id,
          status: VoucherClaimStatus.RESERVED,
          expiresAt: { gt: now },
        },
        data: { status: VoucherClaimStatus.REDEEMED, redeemedAt: now },
      });
      if (claimWrite.count !== 1)
        throw new Error('Voucher claim changed during confirmation');
    }
  }
}
