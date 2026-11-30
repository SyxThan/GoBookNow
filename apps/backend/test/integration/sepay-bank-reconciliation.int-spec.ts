import { createHmac } from 'node:crypto';
import request from 'supertest';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { SepayBankPaymentService } from '../../src/payments/sepay-bank-payment.service.js';
import { SepayBankReconciliationService } from '../../src/payments/sepay-bank-reconciliation.service.js';
import { contendOnRow } from './helpers/concurrency.js';
import { integrationSuite } from './helpers/test-app.js';
import { databaseNow } from './helpers/test-database.js';

const secret = 'synthetic-bank-recovery-test-secret';
const receiver = '000000007007';

describe('SePay Bank reconciliation worker (PostgreSQL)', () => {
  const context = integrationSuite();

  beforeEach(() => {
    vi.stubEnv('SEPAY_BANK_WEBHOOK_SECRET', secret);
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', receiver);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', 'GOBOOK RECOVERY FIXTURE');
  });
  afterEach(() => vi.unstubAllEnvs());

  async function prepare(providerTransactionId: number) {
    const { app, fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const checkout = await app
      .get(PaymentsService)
      .initiateBankQr(scenario.customer.id, booking.id);
    const transactionDate = new Date(
      (await databaseNow(prisma)).getTime() + 7 * 60 * 60 * 1_000,
    )
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const body = JSON.stringify({
      id: providerTransactionId,
      gateway: checkout.bankAccount.bankCode,
      transactionDate,
      accountNumber: checkout.bankAccount.accountNumber,
      code: checkout.transferContent,
      content: checkout.transferContent,
      transferType: 'in',
      transferAmount: Number(checkout.amount),
    });
    const deliver = () => {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = createHmac('sha256', secret)
        .update(`${timestamp}.${body}`)
        .digest('hex');
      return request(app.getHttpServer())
        .post('/api/v1/webhooks/sepay/bank-transactions')
        .type('application/json')
        .set('X-SePay-Timestamp', timestamp)
        .set('X-SePay-Signature', `sha256=${signature}`)
        .send(body);
    };
    const processor = vi
      .spyOn(app.get(SepayBankPaymentService), 'processTransaction')
      .mockRejectedValueOnce(
        new Error('Synthetic error after durable receipt'),
      );
    try {
      await deliver().expect(500);
    } finally {
      processor.mockRestore();
    }

    const receipt = await prisma.paymentProviderTransaction.findUniqueOrThrow({
      where: {
        provider_providerTransactionId: {
          provider: 'SEPAY',
          providerTransactionId: String(providerTransactionId),
        },
      },
    });
    expect(receipt).toMatchObject({
      status: 'RECEIVED',
      appliedPaymentId: null,
      processedAt: null,
    });
    return {
      booking,
      checkout,
      receipt,
      deliver,
      reconciliation: app.get(SepayBankReconciliationService),
    };
  }

  async function ageReceipt(id: string) {
    const { prisma } = context();
    await prisma.paymentProviderTransaction.update({
      where: { id },
      data: {
        receivedAt: new Date((await databaseNow(prisma)).getTime() - 31_000),
      },
    });
  }

  it('recovers a committed receipt once after the grace period, even with Bank QR initiation disabled', async () => {
    const { prisma, fixtures } = context();
    const { booking, checkout, receipt, reconciliation } = await prepare(7001);
    expect(await reconciliation.sweepReceived()).toMatchObject({
      candidateCount: 0,
      attemptedCount: 0,
      failedCount: 0,
    });
    await ageReceipt(receipt.id);
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'false');

    expect(await reconciliation.sweepReceived()).toMatchObject({
      candidateCount: 1,
      attemptedCount: 1,
      failedCount: 0,
    });
    const settled = await prisma.paymentProviderTransaction.findUniqueOrThrow({
      where: { id: receipt.id },
    });
    expect(settled).toMatchObject({
      status: 'MATCHED',
      appliedPaymentId: checkout.paymentId,
    });
    expect(await fixtures.loadBooking(booking.id)).toMatchObject({
      status: 'CONFIRMED',
      payment: { status: 'SUCCEEDED' },
      items: [{ reservation: { status: 'CONFIRMED' } }],
    });
    expect(await reconciliation.sweepReceived()).toMatchObject({
      candidateCount: 0,
      attemptedCount: 0,
    });
    expect(
      await prisma.ticket.count({
        where: { bookingItem: { bookingId: booking.id } },
      }),
    ).toBe(1);
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: receipt.id },
      }),
    ).toEqual(settled);
  });

  it('runs alongside a signed webhook replay under shared Booking/ledger locks without duplicate tickets', async () => {
    const { prisma } = context();
    const { booking, checkout, receipt, deliver, reconciliation } =
      await prepare(7002);
    await ageReceipt(receipt.id);
    await contendOnRow('bookings', booking.id, [
      async () => {
        expect(await reconciliation.sweepReceived()).toMatchObject({
          attemptedCount: 1,
          failedCount: 0,
        });
      },
      async () => {
        await deliver().expect(201, { success: true });
      },
    ]);

    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: receipt.id },
      }),
    ).toMatchObject({
      status: 'MATCHED',
      appliedPaymentId: checkout.paymentId,
    });
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
    expect(
      await prisma.ticket.count({
        where: { bookingItem: { bookingId: booking.id } },
      }),
    ).toBe(1);
  });

  it('retains the receipt as late without reopening an expired Booking or issuing a ticket', async () => {
    const { prisma, fixtures } = context();
    const { booking, checkout, receipt, reconciliation } = await prepare(7003);
    await ageReceipt(receipt.id);
    await fixtures.backdate(booking.id);
    await fixtures.sweep();

    expect(await reconciliation.sweepReceived()).toMatchObject({
      attemptedCount: 1,
      failedCount: 0,
    });
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: receipt.id },
      }),
    ).toMatchObject({
      status: 'LATE_PAYMENT',
      appliedPaymentId: null,
      matchedAttemptId: checkout.attemptId,
    });
    expect(await fixtures.loadBooking(booking.id)).toMatchObject({
      status: 'EXPIRED',
      confirmedAt: null,
      payment: { status: 'PENDING' },
    });
    expect(await prisma.ticket.count()).toBe(0);
  });
});
