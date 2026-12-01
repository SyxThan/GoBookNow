import { createHmac } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from 'pg';
import request, { type Response } from 'supertest';
import type { SepayBankQrResponseDto } from '../../src/payments/dto/sepay-bank-qr-response.dto.js';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { SepayBankPaymentService } from '../../src/payments/sepay-bank-payment.service.js';
import { contendOnRow } from './helpers/concurrency.js';
import type { Scenario } from './helpers/fixtures.js';
import { integrationSuite } from './helpers/test-app.js';
import { databaseNow } from './helpers/test-database.js';
import { assertIntegrationDatabase } from './helpers/test-environment.js';

const secret = 'synthetic-bank-settlement-test-secret';
const accountNumber = '000000000001';
const unknownReference = `GBQ${'FA'.repeat(10)}`;

function transfer(
  id: number,
  checkout: SepayBankQrResponseDto,
  fields: Record<string, unknown> = {},
) {
  const transactionDate = new Date(Date.now() + 7 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  return JSON.stringify({
    id,
    gateway: checkout.bankAccount.bankCode,
    transactionDate,
    accountNumber: checkout.bankAccount.accountNumber,
    code: checkout.transferContent,
    content: checkout.transferContent,
    transferType: 'in',
    transferAmount: Number(checkout.amount),
    referenceCode: `SYNTHETIC-BANK-${id}`,
    ...fields,
  });
}

describe('SePay Bank QR matching and settlement integration', () => {
  const context = integrationSuite();

  beforeEach(() => {
    vi.stubEnv('SEPAY_BANK_WEBHOOK_SECRET', secret);
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', accountNumber);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', 'GOBOOK SETTLEMENT FIXTURE');
  });
  afterEach(() => vi.unstubAllEnvs());

  function deliver(body: string) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac('sha256', secret)
      .update(`${timestamp}.${body}`)
      .digest('hex');
    return request(context().app.getHttpServer())
      .post('/api/v1/webhooks/sepay/bank-transactions')
      .type('application/json')
      .set('X-SePay-Timestamp', timestamp)
      .set('X-SePay-Signature', `sha256=${signature}`)
      .send(body);
  }

  async function startQr(
    scenario: Scenario,
    quantities?: number[],
    voucherCode?: string,
  ) {
    const { app, fixtures } = context();
    const booking = await fixtures.createBookingHoldFixture(
      scenario,
      quantities,
      voucherCode,
    );
    const checkout = await app
      .get(PaymentsService)
      .initiateBankQr(scenario.customer.id, booking.id);
    return { booking, checkout };
  }

  function receipt(providerTransactionId: number) {
    return context().prisma.paymentProviderTransaction.findUniqueOrThrow({
      where: {
        provider_providerTransactionId: {
          provider: 'SEPAY',
          providerTransactionId: String(providerTransactionId),
        },
      },
    });
  }

  function tickets(bookingId: string) {
    return context().prisma.ticket.findMany({
      where: { bookingItem: { bookingId } },
      orderBy: [{ bookingItemId: 'asc' }, { sequenceNo: 'asc' }],
    });
  }

  it('authenticates Bank QR, matches a content-only reference and confirms exactly once across parallel replay', async () => {
    const { app, fixtures, prisma } = context();
    const scenario = await fixtures.createScenario({ slots: 2 });
    const voucher = await fixtures.createVoucher();
    const { booking, checkout } = await startQr(scenario, [2, 3], voucher.code);
    const event = transfer(1001, checkout, { code: null });
    const attempts = Array.from({ length: 4 }, () =>
      deliver(event).expect(201, { success: true }),
    );
    await Promise.all(attempts);

    const confirmed = await fixtures.loadBooking(booking.id);
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      payment: {
        id: checkout.paymentId,
        status: 'SUCCEEDED',
        amount: booking.totalAmount,
      },
      voucherClaim: { status: 'REDEEMED' },
    });
    expect(confirmed.payment?.attempts).toHaveLength(1);
    expect(confirmed.payment?.attempts[0]).toMatchObject({
      id: checkout.attemptId,
      status: 'SUCCEEDED',
      providerTransactionId: null,
    });
    expect(confirmed.items.map((item) => item.reservation?.status)).toEqual([
      'CONFIRMED',
      'CONFIRMED',
    ]);
    expect(await receipt(1001)).toMatchObject({
      status: 'MATCHED',
      matchedAttemptId: checkout.attemptId,
      appliedPaymentId: checkout.paymentId,
    });
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
    const issued = await tickets(booking.id);
    expect(issued).toHaveLength(5);
    expect(issued.every((ticket) => ticket.status === 'ISSUED')).toBe(true);
    expect(await fixtures.available(scenario.slots[0]!.id)).toBe(8);
    expect(await fixtures.available(scenario.slots[1]!.id)).toBe(7);

    await deliver(event).expect(201, { success: true });
    expect(await fixtures.loadBooking(booking.id)).toEqual(confirmed);
    expect(await tickets(booking.id)).toEqual(issued);
    await request(app.getHttpServer())
      .get(`/api/v1/payments/${checkout.paymentId}`)
      .auth(fixtures.token(scenario.customer), { type: 'bearer' })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'SUCCEEDED',
          booking: { status: 'CONFIRMED' },
        });
      });
  });

  it('applies one payment when distinct incoming transactions compete for the same attempt', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const { booking, checkout } = await startQr(scenario);
    const transfers = [2001, 2002, 2003].map((id) => transfer(id, checkout));
    await contendOnRow(
      'bookings',
      booking.id,
      transfers.map((body) => async () => deliver(body).expect(201)),
    );

    const rows = await prisma.paymentProviderTransaction.findMany();
    expect(rows).toHaveLength(3);
    expect(rows.filter(({ status }) => status === 'MATCHED')).toHaveLength(1);
    expect(
      rows.filter(
        ({ appliedPaymentId }) => appliedPaymentId === checkout.paymentId,
      ),
    ).toHaveLength(1);
    expect(
      rows.filter(({ status }) => status === 'MANUAL_REVIEW'),
    ).toHaveLength(2);
    expect(await tickets(booking.id)).toHaveLength(1);
  });

  it('keeps wrong account, direction, amount, unknown reference and ambiguous reference for reconciliation', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const { booking, checkout } = await startQr(scenario);
    const before = await fixtures.loadBooking(booking.id);
    const amount = Number(checkout.amount);
    const cases = [
      [3001, { accountNumber: '000000000002' }, 'WRONG_ACCOUNT'],
      [3002, { transferType: 'out' }, 'WRONG_DIRECTION'],
      [3003, { transferAmount: amount - 1 }, 'AMOUNT_MISMATCH'],
      [3004, { transferAmount: amount + 1 }, 'AMOUNT_MISMATCH'],
      [
        3005,
        { code: unknownReference, content: unknownReference },
        'UNMATCHED',
      ],
      [3006, { code: null, content: 'No reference available' }, 'UNMATCHED'],
      [3007, { content: unknownReference }, 'MANUAL_REVIEW'],
      [
        3008,
        {
          code: null,
          content: `${checkout.transferContent} ${unknownReference}`,
        },
        'MANUAL_REVIEW',
      ],
      [3009, { subAccount: 'SYNTHETIC-SUB-ACCOUNT' }, 'WRONG_ACCOUNT'],
    ] as const;
    for (const [id, fields, status] of cases) {
      await deliver(transfer(id, checkout, fields)).expect(201, {
        success: true,
      });
      expect(await receipt(id)).toMatchObject({
        status,
        appliedPaymentId: null,
      });
    }
    expect(await prisma.paymentProviderTransaction.count()).toBe(cases.length);
    expect(await fixtures.loadBooking(booking.id)).toEqual(before);
    expect(await tickets(booking.id)).toHaveLength(0);
  });

  it('requires manual review when conflicting data is received before automatic application', async () => {
    const { app, fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const { booking, checkout } = await startQr(scenario);
    const before = await fixtures.loadBooking(booking.id);
    const payload = transfer(3501, checkout);
    const processing = vi
      .spyOn(app.get(SepayBankPaymentService), 'processTransaction')
      .mockRejectedValueOnce(
        new Error('Synthetic delay after durable Bank receipt'),
      );
    try {
      await deliver(payload).expect(500);
    } finally {
      processing.mockRestore();
    }

    const canonical = await receipt(3501);
    expect(canonical).toMatchObject({
      status: 'RECEIVED',
      appliedPaymentId: null,
    });
    await deliver(
      transfer(3501, checkout, { transferAmount: Number(checkout.amount) + 1 }),
    ).expect(201, { success: true });
    await deliver(payload).expect(201, { success: true });
    expect(await receipt(3501)).toMatchObject({
      status: 'MANUAL_REVIEW',
      appliedPaymentId: null,
      amount: canonical.amount,
      deliveryFingerprint: canonical.deliveryFingerprint,
    });
    expect(
      await prisma.paymentProviderTransactionConflict.count({
        where: { bankTransactionId: canonical.id },
      }),
    ).toBe(1);
    expect(await fixtures.loadBooking(booking.id)).toEqual(before);
    expect(await tickets(booking.id)).toHaveLength(0);
  });

  it('preserves a late transfer while expiration races and keeps capacity assigned to a replacement hold', async () => {
    const { fixtures } = context();
    const scenario = await fixtures.createScenario({ capacity: 1 });
    const voucher = await fixtures.createVoucher();
    const { booking, checkout } = await startQr(scenario, [1], voucher.code);
    await fixtures.backdate(booking.id);
    const newCustomer = await fixtures.createCustomer();
    const replacement = await fixtures.createBookingHoldFixture({
      ...scenario,
      customer: newCustomer,
    });
    const body = transfer(4001, checkout);

    await Promise.all([
      deliver(body).expect(201, { success: true }),
      fixtures.sweep(),
    ]);
    await fixtures.sweep();
    await deliver(body).expect(201, { success: true });
    const expired = await fixtures.loadBooking(booking.id);
    expect(expired).toMatchObject({
      status: 'EXPIRED',
      confirmedAt: null,
      payment: { status: 'PENDING' },
      voucherClaim: { status: 'RELEASED' },
    });
    expect(expired.items[0]?.reservation?.status).toBe('EXPIRED');
    expect(await receipt(4001)).toMatchObject({
      status: 'LATE_PAYMENT',
      matchedAttemptId: checkout.attemptId,
      appliedPaymentId: null,
    });
    expect(await tickets(booking.id)).toHaveLength(0);
    expect(await fixtures.loadBooking(replacement.id)).toEqual(replacement);
    expect(await fixtures.available(scenario.slots[0]!.id)).toBe(0);
  });

  it('rechecks the hold after waiting for Slot locks through expiry and leaves capacity to the new hold', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario({ capacity: 1 });
    const { booking, checkout } = await startQr(scenario);
    const replacementCustomer = await fixtures.createCustomer();
    const slot = scenario.slots[0]!;
    const gate = new Client({
      connectionString: assertIntegrationDatabase().href,
      connectionTimeoutMillis: 5000,
    });
    const pending: Promise<Response>[] = [];
    await gate.connect();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM slots WHERE id = $1 FOR UPDATE', [
        slot.id,
      ]);
      const now = await databaseNow(prisma);
      const expiresAt = new Date(now.getTime() + 3500);
      await prisma.$transaction([
        prisma.booking.update({
          where: { id: booking.id },
          data: { expiresAt },
        }),
        prisma.reservation.updateMany({
          where: { bookingItem: { bookingId: booking.id } },
          data: { expiresAt },
        }),
      ]);
      pending.push(
        Promise.resolve(deliver(transfer(4501, checkout))),
        Promise.resolve(
          fixtures.holdRequest(replacementCustomer, {
            items: [{ slotId: slot.id, quantity: 1 }],
          }),
        ),
      );
      for (const response of pending) void response.catch(() => undefined);

      let blocked = 0;
      const deadline = performance.now() + 1500;
      while (blocked < pending.length && performance.now() < deadline) {
        await gate.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await gate.query<{ blocked: number }>(
          `WITH RECURSIVE waiting(pid) AS (
             SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
             UNION
             SELECT activity.pid FROM pg_stat_activity activity
             JOIN waiting ON waiting.pid = ANY(pg_blocking_pids(activity.pid))
           ) SELECT count(*)::int AS blocked FROM waiting WHERE clock_timestamp() < $1`,
          [expiresAt],
        );
        blocked = rows[0]?.blocked ?? 0;
        if (blocked < pending.length) await wait(10);
      }
      expect(blocked).toBe(pending.length);
      await gate.query(
        'SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM $1::timestamptz - clock_timestamp())))',
        [expiresAt],
      );
      await gate.query('COMMIT');

      const [bank, replacement] = await Promise.all(pending);
      expect(bank?.status).toBe(201);
      expect(replacement?.status).toBe(201);
      await fixtures.sweep();
      expect(await fixtures.loadBooking(booking.id)).toMatchObject({
        status: 'EXPIRED',
        confirmedAt: null,
        payment: { status: 'PENDING' },
      });
      expect(await fixtures.loadBooking(replacement?.body.id)).toMatchObject({
        status: 'PENDING_PAYMENT',
        items: [{ reservation: { slotId: slot.id, status: 'HELD' } }],
      });
      expect(await receipt(4501)).toMatchObject({
        status: 'LATE_PAYMENT',
        appliedPaymentId: null,
      });
      expect(await tickets(booking.id)).toHaveLength(0);
      expect(await fixtures.available(slot.id)).toBe(0);
    } finally {
      await gate.query('ROLLBACK');
      await Promise.allSettled(pending);
      await gate.end();
    }
  });

  it('rolls back settlement on Ticket persistence failure and can retry the durable receipt', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const { booking, checkout } = await startQr(scenario);
    const before = await fixtures.loadBooking(booking.id);
    const body = transfer(5001, checkout);

    await prisma.$executeRaw`ALTER TABLE tickets ADD CONSTRAINT m04_ticket_fixture_failure CHECK (status <> 'ISSUED')`;
    try {
      const failed = await deliver(body);
      expect([500, 503]).toContain(failed.status);
      expect(failed.body).not.toHaveProperty('success');
      expect(await fixtures.loadBooking(booking.id)).toEqual(before);
      expect(await receipt(5001)).toMatchObject({
        status: 'RECEIVED',
        appliedPaymentId: null,
      });
      expect(await tickets(booking.id)).toHaveLength(0);
    } finally {
      await prisma.$executeRaw`ALTER TABLE tickets DROP CONSTRAINT m04_ticket_fixture_failure`;
    }

    await deliver(body).expect(201, { success: true });
    expect(await receipt(5001)).toMatchObject({
      status: 'MATCHED',
      appliedPaymentId: checkout.paymentId,
    });
    expect(await tickets(booking.id)).toHaveLength(1);
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
  });

  it('permits only one winner when Hosted and Bank deliveries target the same Payment', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const { booking, checkout } = await startQr(scenario);
    // Simulate an overlapping legacy attempt; current initiation prevents creating this state.
    const hosted = await prisma.paymentAttempt.create({
      data: {
        paymentId: checkout.paymentId,
        provider: 'SEPAY',
        method: 'HOSTED_CHECKOUT',
        merchantReference: `GBK${fixtures.unique()}`,
        amount: BigInt(checkout.amount),
        currency: checkout.currency,
        expiresAt: booking.expiresAt,
      },
    });
    const gateway = fixtures.ipn({
      merchantReference: hosted.merchantReference,
      amount: checkout.amount,
    });
    const body = transfer(6001, checkout);
    await contendOnRow('bookings', booking.id, [
      async () => fixtures.sendIpn(gateway).expect(200, { success: true }),
      async () => deliver(body).expect(201, { success: true }),
    ]);

    const confirmed = await fixtures.loadBooking(booking.id);
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      payment: { status: 'SUCCEEDED' },
    });
    const succeeded = confirmed.payment?.attempts.filter(
      ({ status }) => status === 'SUCCEEDED',
    );
    expect(succeeded).toHaveLength(1);
    const ledger = await receipt(6001);
    if (succeeded?.[0]?.method === 'BANK_QR') {
      expect(ledger).toMatchObject({
        status: 'MATCHED',
        appliedPaymentId: checkout.paymentId,
      });
      expect(
        await prisma.paymentReconciliation.count({
          where: { providerTransactionId: gateway.transaction.transaction_id },
        }),
      ).toBe(1);
    } else {
      expect(ledger).toMatchObject({
        status: 'MANUAL_REVIEW',
        appliedPaymentId: null,
      });
      expect(succeeded?.[0]).toMatchObject({
        id: hosted.id,
        providerTransactionId: gateway.transaction.transaction_id,
      });
    }
    expect(await tickets(booking.id)).toHaveLength(1);
  });
});
