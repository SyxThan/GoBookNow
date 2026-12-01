import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { SepayBankMonitorService } from '../../src/payments/sepay-bank-monitor.service.js';
import { integrationSuite } from './helpers/test-app.js';
import { databaseNow } from './helpers/test-database.js';

const secondsAgo = (now: Date, seconds: number) =>
  new Date(now.getTime() - seconds * 1_000);
const fixtureAccount = '000000000001';

describe('SePay Bank monitoring snapshot (PostgreSQL)', () => {
  const context = integrationSuite();

  function ledger(
    data: Partial<Prisma.PaymentProviderTransactionUncheckedCreateInput>,
  ) {
    return context().prisma.paymentProviderTransaction.create({
      data: {
        provider: 'SEPAY',
        providerTransactionId: randomUUID(),
        direction: 'IN',
        bankCode: 'TPBank',
        accountNumber: fixtureAccount,
        amount: 250_000n,
        currency: 'VND',
        transactedAt: new Date(),
        deliveryFingerprint: 'a'.repeat(64),
        ...data,
      },
    });
  }

  async function paidBooking(now: Date) {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const payment = await prisma.payment.create({
      data: {
        bookingId: booking.id,
        status: 'SUCCEEDED',
        amount: booking.totalAmount,
        currency: booking.currency,
        succeededAt: now,
      },
    });
    return { booking, payment };
  }

  it('counts stale receipts and excludes resolved exceptions until another delivery conflicts', async () => {
    const { app, fixtures, prisma } = context();
    const monitor = app.get(SepayBankMonitorService);
    const now = await databaseNow(prisma);
    const old = secondsAgo(now, 900);
    const fresh = secondsAgo(now, 10);
    const admin = await fixtures.createAdmin();
    const { booking, payment } = await paidBooking(now);
    const applied = await prisma.paymentAttempt.create({
      data: {
        paymentId: payment.id,
        method: 'BANK_QR',
        provider: 'SEPAY',
        status: 'SUCCEEDED',
        merchantReference: `GBQ${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`,
        amount: payment.amount,
        currency: payment.currency,
        expiresAt: booking.expiresAt,
        succeededAt: now,
        bankCode: 'TPBank',
        bankAccountNumber: fixtureAccount,
        bankAccountName: 'SYNTHETIC FIXTURE',
      },
    });
    const records = await Promise.all([
      ledger({ status: 'RECEIVED', receivedAt: old }),
      ledger({ status: 'RECEIVED', receivedAt: fresh }),
      ledger({ status: 'LATE_PAYMENT', receivedAt: old }),
      ledger({ status: 'AMOUNT_MISMATCH', receivedAt: fresh }),
      ledger({ status: 'AMOUNT_MISMATCH', receivedAt: old }),
      ledger({
        status: 'MATCHED',
        receivedAt: old,
        matchedAttemptId: applied.id,
        appliedPaymentId: payment.id,
      }),
    ]);
    const resolvedMismatch = records[4]!;
    const matched = records[5]!;
    const conflict = (fingerprint: string) =>
      prisma.paymentProviderTransactionConflict.create({
        data: {
          bankTransactionId: matched.id,
          deliveryFingerprint: fingerprint.repeat(64),
          facts: { direction: 'IN', amount: '249999', currency: 'VND' },
        },
      });
    const resolution = (
      id: string,
      conflictCount: number | string,
      createdAt: Date,
    ) =>
      prisma.auditLog.create({
        data: {
          actorUserId: admin.id,
          action: 'BANK_TRANSACTION_RESOLVED',
          entityType: 'PaymentProviderTransaction',
          // Historical writers could persist the accepted UUID path casing.
          entityId: id.toUpperCase(),
          metadata: { conflictCount },
          createdAt,
        },
      });

    await conflict('b');
    await resolution(resolvedMismatch.id, 0, secondsAgo(now, 30));
    await resolution(matched.id, 1, secondsAgo(now, 30));
    const snapshot = await monitor.collect();
    const withoutReopened = {
      receivedCount: 2,
      staleReceivedCount: 1,
      unresolvedExceptionCount: 2,
      overdueExceptionCount: 1,
      unresolvedConflictCount: 0,
      latePaymentCount: 1,
      amountMismatchCount: 1,
      pendingRefundCount: 0,
    };
    expect(snapshot).toMatchObject(withoutReopened);
    expect(snapshot.oldestReceivedAgeSeconds).toBeGreaterThanOrEqual(900);

    await conflict('c');
    const reopened = {
      ...withoutReopened,
      unresolvedExceptionCount: 3,
      overdueExceptionCount: 2,
      unresolvedConflictCount: 1,
    };
    expect(await monitor.collect()).toMatchObject(reopened);
    // Matching the actual numeric JSON count is required, not its string form.
    await resolution(matched.id, '2', secondsAgo(now, 20));
    expect(await monitor.collect()).toMatchObject(reopened);
    await resolution(matched.id, 2, secondsAgo(now, 10));
    expect(await monitor.collect()).toMatchObject(withoutReopened);

    expect(
      await prisma.paymentProviderTransaction.findMany({
        select: { id: true, status: true, appliedPaymentId: true },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(
      records
        .map(({ id, status, appliedPaymentId }) => ({
          id,
          status,
          appliedPaymentId,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    );
    expect(await prisma.auditLog.count()).toBe(4);
  });

  it('counts pending, approved and overdue obligations across both refund sources', async () => {
    const { app, fixtures, prisma } = context();
    const now = await databaseNow(prisma);
    const monitor = app.get(SepayBankMonitorService);
    const admin = await fixtures.createAdmin();
    const { payment } = await paidBooking(now);
    const receipt = await ledger({ status: 'UNMATCHED', receivedAt: now });
    const pending = {
      amount: 1_000n,
      kind: 'PARTIAL' as const,
      status: 'PENDING' as const,
      reason: 'MANUAL_ADJUSTMENT' as const,
      currency: 'VND',
    };
    const approval = {
      approvedAt: secondsAgo(now, 60),
      approvedByUserId: admin.id,
    };
    const success = {
      status: 'SUCCEEDED' as const,
      ...approval,
      succeededAt: now,
      executedByUserId: admin.id,
      transferReference: 'SYNTHETIC-COMPLETED-TRANSFER',
    };
    await prisma.refund.createMany({
      data: [
        {
          ...pending,
          paymentId: payment.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 172_800),
        },
        {
          ...pending,
          ...approval,
          paymentId: payment.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 3600),
        },
        {
          ...pending,
          ...success,
          paymentId: payment.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 172_800),
        },
      ],
    });
    await prisma.bankRefund.createMany({
      data: [
        {
          ...pending,
          bankTransactionId: receipt.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 3600),
        },
        {
          ...pending,
          ...approval,
          bankTransactionId: receipt.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 259_200),
        },
        {
          ...pending,
          ...success,
          bankTransactionId: receipt.id,
          idempotencyKey: randomUUID(),
          requestedAt: secondsAgo(now, 172_800),
        },
      ],
    });

    const snapshot = await monitor.collect();
    expect(snapshot).toMatchObject({
      pendingRefundCount: 4,
      approvedPendingRefundCount: 2,
      overdueRefundCount: 2,
    });
    expect(snapshot.oldestPendingRefundAgeSeconds).toBeGreaterThanOrEqual(
      259_200,
    );
    expect(JSON.stringify(snapshot)).not.toContain(fixtureAccount);
    expect(JSON.stringify(snapshot)).not.toContain(success.transferReference);
    expect(await prisma.refund.count({ where: { status: 'SUCCEEDED' } })).toBe(
      1,
    );
    expect(
      await prisma.bankRefund.count({ where: { status: 'SUCCEEDED' } }),
    ).toBe(1);
  });
});
