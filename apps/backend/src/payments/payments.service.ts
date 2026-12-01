import { randomBytes } from 'node:crypto';
import { bindContext } from '../observability/context.js';
import { logger } from '../observability/logger.js';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BankTransactionDirection,
  BankTransactionStatus,
  BookingStatus,
  PaymentAttemptMethod,
  PaymentAttemptStatus,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  ReservationStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma/prisma.service.js';
import type { SepayBankQrResponseDto } from './dto/sepay-bank-qr-response.dto.js';
import type { SepayPaymentResponseDto } from './dto/sepay-payment-response.dto.js';
import type { PaymentResultResponseDto } from './dto/payment-result-response.dto.js';
import {
  PAYMENT_CHECKOUT_PROVIDER,
  type PaymentCheckoutProvider,
} from './providers/payment-checkout-provider.js';
import {
  SEPAY_BANK_QR_BANK_CODE,
  SepayBankQrProvider,
} from './providers/sepay/sepay-bank-qr.provider.js';

const CREATION_RETRY_LIMIT = 5;
// These manual-review reasons are only assigned after a Bank QR receipt passes
// the receiving account and reference checks in SepayBankPaymentService.
const CUSTOMER_BANK_REVIEW_REASONS = [
  'PAYMENT_ALREADY_APPLIED',
  'BOOKING_NOT_PAYABLE',
  'RESERVATION_MISMATCH',
  'VOUCHER_CLAIM_INVALID',
  'CAPACITY_UNAVAILABLE',
];

type DbNowRow = { now: Date };
type LockedBookingRow = { id: string };

const payableBookingSelect = {
  id: true,
  bookingCode: true,
  customerId: true,
  status: true,
  totalAmount: true,
  currency: true,
  expiresAt: true,
  items: {
    select: {
      reservation: { select: { status: true, expiresAt: true } },
    },
  },
  payment: {
    select: {
      id: true,
      status: true,
      amount: true,
      currency: true,
    },
  },
} as const satisfies Prisma.BookingSelect;

const checkoutAttemptSelect = {
  id: true,
  provider: true,
  method: true,
  status: true,
  amount: true,
  currency: true,
  merchantReference: true,
  expiresAt: true,
  bankCode: true,
  bankAccountNumber: true,
  bankAccountName: true,
} as const satisfies Prisma.PaymentAttemptSelect;

type PayableBooking = Prisma.BookingGetPayload<{
  select: typeof payableBookingSelect;
}>;
type CheckoutAttempt = Prisma.PaymentAttemptGetPayload<{
  select: typeof checkoutAttemptSelect;
}>;

type PaymentTransactionClient = Pick<
  Prisma.TransactionClient,
  '$queryRaw' | 'booking' | 'payment' | 'paymentAttempt'
>;

type InitiationContext = Readonly<{
  paymentId: string;
  attempt: CheckoutAttempt & { expiresAt: Date };
  bookingCode: string;
  now: Date;
}>;

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_CHECKOUT_PROVIDER)
    private readonly checkoutProvider: PaymentCheckoutProvider,
    private readonly bankQr: SepayBankQrProvider,
  ) {}

  async initiateSepay(
    customerId: string,
    bookingId: string,
  ): Promise<SepayPaymentResponseDto> {
    const { paymentId, attempt, bookingCode } = await this.createOrReuseAttempt(
      customerId,
      bookingId,
      PaymentAttemptMethod.HOSTED_CHECKOUT,
    );
    bindContext({ bookingId, paymentId });
    logger.emit('info', 'payment.initiated', {
      bookingId,
      paymentId,
      amount: attempt.amount,
      currency: attempt.currency,
    });
    const checkout = await this.checkoutProvider.createCheckout({
      paymentId,
      merchantReference: attempt.merchantReference,
      amount: attempt.amount,
      currency: attempt.currency,
      description: `GoBook payment ${bookingCode}`,
      customerId,
    });

    return {
      paymentId,
      attemptId: attempt.id,
      provider: attempt.provider,
      status: attempt.status,
      amount: attempt.amount.toString(),
      currency: attempt.currency,
      merchantReference: attempt.merchantReference,
      paymentUrl: checkout.paymentUrl,
      method: checkout.method,
      formFields: checkout.formFields,
      expiresAt: attempt.expiresAt.toISOString(),
    };
  }

  async initiateBankQr(
    customerId: string,
    bookingId: string,
  ): Promise<SepayBankQrResponseDto> {
    const context = await this.createOrReuseAttempt(
      customerId,
      bookingId,
      PaymentAttemptMethod.BANK_QR,
    );
    const response = this.bankQrResponse(context);
    bindContext({ bookingId, paymentId: context.paymentId });
    logger.emit('info', 'payment.initiated', {
      bookingId,
      paymentId: context.paymentId,
      attemptId: context.attempt.id,
      method: PaymentAttemptMethod.BANK_QR,
    });
    return response;
  }

  async getBankQr(
    customerId: string,
    bookingId: string,
  ): Promise<SepayBankQrResponseDto> {
    const response = await this.prisma.$transaction(async (transaction) => {
      const { booking, now } = await this.lockOwnedBooking(
        transaction,
        customerId,
        bookingId,
      );
      const { payment } = booking;
      const attempt =
        payment &&
        (await this.findActiveAttempt(
          transaction,
          payment.id,
          now,
          PaymentAttemptMethod.BANK_QR,
        ));
      if (!payment || !attempt) {
        throw new NotFoundException({
          code: 'BANK_QR_ATTEMPT_NOT_FOUND',
          message: 'No active Bank QR attempt was found.',
        });
      }

      const expiresAt = this.assertPayableBooking(
        booking,
        now,
        PaymentAttemptMethod.BANK_QR,
      );
      this.assertPayablePayment(payment, booking);
      return this.bankQrResponse(
        this.checkoutContext(booking, payment, attempt, expiresAt, now),
      );
    });
    bindContext({ bookingId, paymentId: response.paymentId });
    return response;
  }

  async getPaymentResult(
    customerId: string,
    paymentId: string,
  ): Promise<PaymentResultResponseDto> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        status: true,
        amount: true,
        currency: true,
        attempts: {
          where: {
            method: PaymentAttemptMethod.BANK_QR,
            bankTransactions: {
              some: {
                direction: BankTransactionDirection.IN,
                OR: [
                  {
                    status: {
                      in: [
                        BankTransactionStatus.AMOUNT_MISMATCH,
                        BankTransactionStatus.LATE_PAYMENT,
                      ],
                    },
                  },
                  {
                    status: BankTransactionStatus.MANUAL_REVIEW,
                    matchingReason: { in: CUSTOMER_BANK_REVIEW_REASONS },
                  },
                ],
              },
            },
          },
          select: { id: true },
          take: 1,
        },
        booking: {
          select: {
            id: true,
            customerId: true,
            status: true,
            expiresAt: true,
          },
        },
      },
    });

    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.booking.customerId !== customerId) {
      throw new ForbiddenException('Payment belongs to another customer');
    }
    bindContext({ bookingId: payment.booking.id, paymentId: payment.id });

    return {
      id: payment.id,
      status: payment.status,
      amount: payment.amount.toString(),
      currency: payment.currency,
      booking: {
        id: payment.booking.id,
        status: payment.booking.status,
      },
      expiresAt: payment.booking.expiresAt?.toISOString() ?? null,
      ...(payment.attempts.length > 0 && { bankQrReviewRequired: true }),
    };
  }

  private async createOrReuseAttempt(
    customerId: string,
    bookingId: string,
    method: PaymentAttemptMethod,
  ): Promise<InitiationContext> {
    for (let retry = 0; retry < CREATION_RETRY_LIMIT; retry += 1) {
      try {
        return await this.prisma.$transaction((transaction) =>
          this.createOrReuseAttemptInTransaction(
            transaction,
            customerId,
            bookingId,
            method,
          ),
        );
      } catch (error: unknown) {
        if (!this.isUniqueConstraintError(error)) throw error;
      }
    }

    throw new ConflictException({
      code: 'PAYMENT_INITIATION_CONFLICT',
      message: 'Could not initialize payment. Please try again.',
    });
  }

  private async createOrReuseAttemptInTransaction(
    transaction: PaymentTransactionClient,
    customerId: string,
    bookingId: string,
    method: PaymentAttemptMethod,
  ): Promise<InitiationContext> {
    const { booking, now } = await this.lockOwnedBooking(
      transaction,
      customerId,
      bookingId,
    );
    const expiresAt = this.assertPayableBooking(booking, now, method);

    if (booking.payment) {
      this.assertPayablePayment(booking.payment, booking);
      const existingAttempt = await this.findActiveAttempt(
        transaction,
        booking.payment.id,
        now,
      );
      if (existingAttempt) {
        if (existingAttempt.method !== method) {
          throw new ConflictException({
            code:
              method === PaymentAttemptMethod.BANK_QR
                ? 'HOSTED_CHECKOUT_ACTIVE'
                : 'BANK_QR_ACTIVE',
            message: 'Another checkout method is already active.',
          });
        }
        return this.checkoutContext(
          booking,
          booking.payment,
          existingAttempt,
          expiresAt,
          now,
        );
      }
    }

    const bankQrEnabled = this.bankQr.isEnabled();
    if (method === PaymentAttemptMethod.BANK_QR && !bankQrEnabled) {
      throw new ConflictException({
        code: 'BANK_QR_DISABLED',
        message: 'New Bank QR attempts are disabled.',
      });
    }
    if (method === PaymentAttemptMethod.HOSTED_CHECKOUT && bankQrEnabled) {
      throw new ConflictException({
        code: 'BANK_QR_REQUIRED',
        message: 'Use Bank QR to start a new payment attempt.',
      });
    }

    const bankSnapshot =
      method === PaymentAttemptMethod.BANK_QR
        ? this.bankQr.getAccountSnapshot()
        : undefined;
    const payment =
      booking.payment ??
      (await transaction.payment.create({
        data: {
          bookingId: booking.id,
          status: PaymentStatus.PENDING,
          amount: booking.totalAmount,
          currency: booking.currency,
        },
        select: payableBookingSelect.payment.select,
      }));
    const attempt = await transaction.paymentAttempt.create({
      data: {
        paymentId: payment.id,
        provider: PaymentProvider.SEPAY,
        method,
        status: PaymentAttemptStatus.PENDING,
        amount: payment.amount,
        currency: payment.currency,
        merchantReference: this.generateMerchantReference(method),
        expiresAt,
        ...bankSnapshot,
      },
      select: checkoutAttemptSelect,
    });
    return this.checkoutContext(booking, payment, attempt, expiresAt, now);
  }

  private async lockOwnedBooking(
    transaction: PaymentTransactionClient,
    customerId: string,
    bookingId: string,
  ): Promise<{ booking: PayableBooking; now: Date }> {
    const locked = await transaction.$queryRaw<LockedBookingRow[]>(Prisma.sql`
      SELECT "id"
      FROM "bookings"
      WHERE "id" = ${bookingId}::uuid
      FOR UPDATE
    `);
    if (!locked[0]) throw new NotFoundException('Booking not found');

    const now = await this.getDatabaseNow(transaction);
    const booking = await transaction.booking.findUnique({
      where: { id: bookingId },
      select: payableBookingSelect,
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.customerId !== customerId) {
      throw new ForbiddenException('Booking belongs to another customer');
    }
    return { booking, now };
  }

  private findActiveAttempt(
    transaction: PaymentTransactionClient,
    paymentId: string,
    now: Date,
    method?: PaymentAttemptMethod,
  ) {
    return transaction.paymentAttempt.findFirst({
      where: {
        paymentId,
        provider: PaymentProvider.SEPAY,
        ...(method && { method }),
        status: PaymentAttemptStatus.PENDING,
        expiresAt: { gt: now },
      },
      select: checkoutAttemptSelect,
      orderBy: { createdAt: 'desc' },
    });
  }

  private checkoutContext(
    booking: PayableBooking,
    payment: NonNullable<PayableBooking['payment']>,
    attempt: CheckoutAttempt,
    expiresAt: Date,
    now: Date,
  ): InitiationContext {
    if (
      !attempt.expiresAt ||
      attempt.expiresAt > expiresAt ||
      attempt.amount !== payment.amount ||
      attempt.currency !== payment.currency
    ) {
      throw new ConflictException({
        code: 'PAYMENT_ATTEMPT_NOT_PAYABLE',
        message: 'Payment attempt snapshot is not payable.',
      });
    }

    return {
      paymentId: payment.id,
      attempt: { ...attempt, expiresAt: attempt.expiresAt },
      bookingCode: booking.bookingCode,
      now,
    };
  }

  private bankQrResponse({
    paymentId,
    attempt,
    now,
  }: InitiationContext): SepayBankQrResponseDto {
    const { bankCode, bankAccountNumber, bankAccountName, merchantReference } =
      attempt;
    if (
      bankCode !== SEPAY_BANK_QR_BANK_CODE ||
      !bankAccountNumber ||
      !bankAccountName
    ) {
      throw new ConflictException({
        code: 'PAYMENT_ATTEMPT_NOT_PAYABLE',
        message: 'Payment attempt snapshot is not payable.',
      });
    }

    return {
      paymentId,
      attemptId: attempt.id,
      method: PaymentAttemptMethod.BANK_QR,
      amount: attempt.amount.toString(),
      currency: 'VND',
      bankAccount: {
        bankCode,
        accountNumber: bankAccountNumber,
        accountName: bankAccountName,
      },
      transferContent: merchantReference,
      qrUrl: this.bankQr.createQrUrl(
        bankAccountNumber,
        attempt.amount,
        merchantReference,
      ),
      expiresAt: attempt.expiresAt.toISOString(),
      serverTime: now.toISOString(),
    };
  }

  private assertPayableBooking(
    booking: PayableBooking,
    now: Date,
    method: PaymentAttemptMethod,
  ): Date {
    if (booking.status !== BookingStatus.PENDING_PAYMENT) {
      throw new ConflictException({
        code: 'BOOKING_NOT_PAYABLE',
        message: `Booking in ${booking.status} status cannot be paid.`,
      });
    }
    if (!booking.expiresAt || booking.expiresAt <= now) {
      throw new ConflictException({
        code: 'BOOKING_EXPIRED',
        message: 'Booking hold has expired.',
      });
    }
    if (booking.totalAmount === 0n) {
      throw new ConflictException({
        code: 'FREE_BOOKING_PAYMENT_NOT_REQUIRED',
        message: 'Free bookings do not require SePay payment.',
      });
    }
    if (booking.totalAmount < 0n) {
      throw new ConflictException({
        code: 'BOOKING_NOT_PAYABLE',
        message: 'Booking amount is not payable.',
      });
    }
    if (booking.currency !== 'VND') {
      throw new ConflictException({
        code: 'UNSUPPORTED_PAYMENT_CURRENCY',
        message: 'SePay initiation supports VND bookings only.',
      });
    }
    if (booking.items.length === 0) {
      throw new ConflictException({
        code: 'BOOKING_HOLD_NOT_PAYABLE',
        message: 'Booking reservation hold is no longer payable.',
      });
    }

    let holdExpiresAt = booking.expiresAt;
    for (const { reservation } of booking.items) {
      if (
        !reservation ||
        reservation.status !== ReservationStatus.HELD ||
        !reservation.expiresAt ||
        reservation.expiresAt <= now
      ) {
        throw new ConflictException({
          code: 'BOOKING_HOLD_NOT_PAYABLE',
          message: 'Booking reservation hold is no longer payable.',
        });
      }
      if (reservation.expiresAt < holdExpiresAt) {
        holdExpiresAt = reservation.expiresAt;
      }
    }
    return method === PaymentAttemptMethod.BANK_QR
      ? holdExpiresAt
      : booking.expiresAt;
  }

  private assertPayablePayment(
    payment: {
      status: PaymentStatus;
      amount: bigint;
      currency: string;
    },
    booking: Pick<PayableBooking, 'totalAmount' | 'currency'>,
  ): void {
    if (payment.status !== PaymentStatus.PENDING) {
      throw new ConflictException({
        code: 'PAYMENT_NOT_PAYABLE',
        message: `Payment in ${payment.status} status cannot be initiated.`,
      });
    }
    if (
      payment.amount <= 0n ||
      payment.currency !== 'VND' ||
      payment.amount !== booking.totalAmount ||
      payment.currency !== booking.currency
    ) {
      throw new ConflictException({
        code: 'PAYMENT_NOT_PAYABLE',
        message: 'Payment snapshot is not eligible for SePay.',
      });
    }
  }

  private async getDatabaseNow(
    transaction: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ): Promise<Date> {
    const [row] = await transaction.$queryRaw<DbNowRow[]>`
      SELECT clock_timestamp() AS "now"
    `;
    if (!row) throw new Error('Failed to read database time');
    return row.now;
  }

  private generateMerchantReference(method: PaymentAttemptMethod): string {
    return method === PaymentAttemptMethod.BANK_QR
      ? `GBQ${randomBytes(10).toString('hex').toUpperCase()}`
      : `GBK${randomBytes(8).toString('hex').toUpperCase()}`;
  }

  private isUniqueConstraintError(
    error: unknown,
  ): error is Prisma.PrismaClientKnownRequestError {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
