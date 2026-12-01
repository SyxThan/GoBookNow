import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from 'pg';
import request, { type Response, type Test } from 'supertest';
import { contendOnRow } from './helpers/concurrency.js';
import { integrationSuite } from './helpers/test-app.js';
import { databaseNow } from './helpers/test-database.js';
import { assertIntegrationDatabase } from './helpers/test-environment.js';

const bankQrPath = '/api/v1/payments/sepay/bank-qr';
const hostedPath = '/api/v1/payments/sepay';
const noStore = /\bprivate\b,\s*\bno-store\b/;
const account = {
  bankCode: 'TPBank',
  accountNumber: '000000000001',
  accountName: 'GOBOOK INTEGRATION FIXTURE',
};

describe('SePay Bank QR checkout integration', () => {
  const context = integrationSuite();

  beforeEach(() => {
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', account.accountNumber);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', account.accountName);
  });

  afterEach(() => vi.unstubAllEnvs());

  function api(token?: string) {
    const server = request(context().app.getHttpServer());
    const authorize = (call: Test) =>
      token ? call.auth(token, { type: 'bearer' }) : call;
    return {
      start: (body: object) => authorize(server.post(bankQrPath).send(body)),
      read: (query: object) => authorize(server.get(bankQrPath).query(query)),
      hosted: (bookingId: string) =>
        authorize(server.post(hostedPath).send({ bookingId })),
    };
  }

  it('requires a Customer owner, rejects untrusted input, and cannot create during GET', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const input = { bookingId: booking.id };

    await api().start(input).expect(401);
    await api().read(input).expect(401);
    const admin = api(fixtures.token(await fixtures.createAdmin()));
    await admin.start(input).expect(403);
    await admin.read(input).expect(403);
    const stranger = api(fixtures.token(await fixtures.createCustomer()));
    await stranger.start(input).expect(403);
    await stranger.read(input).expect(403);

    const owner = api(fixtures.token(scenario.customer));
    await owner.start({ bookingId: 'invalid' }).expect(400);
    await owner.read({ bookingId: 'invalid' }).expect(400);
    await owner
      .start({ ...input, amount: 1, bankAccount: account })
      .expect(400);
    await owner.read({ ...input, transferContent: 'UNTRUSTED' }).expect(400);
    await owner.start({ bookingId: randomUUID() }).expect(404);
    const missing = await owner.read(input).expect(404);
    expect(missing.body.code).toBe('BANK_QR_ATTEMPT_NOT_FOUND');
    expect(await prisma.payment.count()).toBe(0);
    expect(await prisma.paymentAttempt.count()).toBe(0);
  });

  it('returns the discounted backend amount and a private TPBank snapshot timed by PostgreSQL', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const voucher = await fixtures.createVoucher();
    const booking = await fixtures.createBookingHoldFixture(
      scenario,
      [2],
      voucher.code,
    );
    const owner = api(fixtures.token(scenario.customer));
    const input = { bookingId: booking.id };
    const before = await databaseNow(prisma);
    const started = await owner
      .start(input)
      .expect(201)
      .expect('Cache-Control', noStore);
    const after = await databaseNow(prisma);

    expect(started.body).toMatchObject({
      method: 'BANK_QR',
      amount: '490000',
      currency: 'VND',
      bankAccount: account,
      transferContent: expect.stringMatching(/^GBQ[0-9A-F]{20}$/),
      expiresAt: booking.expiresAt!.toISOString(),
    });
    expect(started.body).not.toHaveProperty('formFields');
    expect(started.body).not.toHaveProperty('paymentUrl');
    const serverTime = Date.parse(started.body.serverTime);
    expect(serverTime).toBeGreaterThanOrEqual(before.getTime());
    expect(serverTime).toBeLessThanOrEqual(after.getTime());

    const qr = new URL(started.body.qrUrl);
    expect(`${qr.origin}${qr.pathname}`).toBe('https://vietqr.app/img');
    expect(Object.fromEntries(qr.searchParams)).toEqual({
      acc: account.accountNumber,
      bank: account.bankCode,
      amount: '490000',
      des: started.body.transferContent,
    });
    const bookingWithPayment = await fixtures.loadBooking(booking.id);
    expect(bookingWithPayment.payment).toMatchObject({
      id: started.body.paymentId,
      amount: 490_000n,
      status: 'PENDING',
    });
    expect(bookingWithPayment.payment?.attempts).toHaveLength(1);
    expect(bookingWithPayment.payment?.attempts[0]).toMatchObject({
      id: started.body.attemptId,
      method: 'BANK_QR',
      merchantReference: started.body.transferContent,
      amount: 490_000n,
      providerTransactionId: null,
      bankCode: account.bankCode,
      bankAccountNumber: account.accountNumber,
      bankAccountName: account.accountName,
    });
    const read = await owner
      .read(input)
      .expect(200)
      .expect('Cache-Control', noStore);
    expect(read.body).toEqual({
      ...started.body,
      serverTime: read.body.serverTime,
    });
    expect(await fixtures.loadBooking(booking.id)).toEqual(bookingWithPayment);
  });

  it('returns one attempt across contended Bank QR starts and a simultaneous read', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const input = { bookingId: booking.id };
    const owner = api(fixtures.token(scenario.customer));
    const start = async () => owner.start(input).expect(201);
    const [first, second, third, concurrentRead] = await contendOnRow(
      'bookings',
      booking.id,
      [start, start, start, async () => owner.read(input)],
    );
    const read = await owner.read(input).expect(200);
    expect([200, 404]).toContain(concurrentRead.status);
    const expected = {
      paymentId: first.body.paymentId,
      attemptId: first.body.attemptId,
      expiresAt: first.body.expiresAt,
      transferContent: first.body.transferContent,
      qrUrl: first.body.qrUrl,
    };
    for (const result of [second, third, concurrentRead, read]) {
      if (result.status === 404) {
        expect(result.body.code).toBe('BANK_QR_ATTEMPT_NOT_FOUND');
      } else {
        expect(result.body).toMatchObject(expected);
      }
    }
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentAttempt.count()).toBe(1);
  });

  it('continues existing QR after account rotation or flag rollback and keeps Hosted attempts isolated', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const owner = api(fixtures.token(scenario.customer));
    const oldHostedBooking = await fixtures.createBookingHoldFixture(scenario);
    const qrBooking = await fixtures.createBookingHoldFixture(scenario);
    const newBooking = await fixtures.createBookingHoldFixture(scenario);
    const qrInput = { bookingId: qrBooking.id };

    vi.stubEnv('SEPAY_BANK_QR_ENABLED', undefined);
    const legacy = await owner.hosted(oldHostedBooking.id).expect(201);
    expect(legacy.body.method).toBe('POST');
    const disabled = await owner.start(qrInput).expect(409);
    expect(disabled.body.code).toBe('BANK_QR_DISABLED');

    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    const activeHosted = await owner
      .start({ bookingId: oldHostedBooking.id })
      .expect(409);
    expect(activeHosted.body.code).toBe('HOSTED_CHECKOUT_ACTIVE');
    const continuedHosted = await owner.hosted(oldHostedBooking.id).expect(201);
    expect(continuedHosted.body).toEqual(legacy.body);
    const required = await owner.hosted(qrBooking.id).expect(409);
    expect(required.body.code).toBe('BANK_QR_REQUIRED');
    const bank = await owner.start(qrInput).expect(201);
    expect(bank.body.paymentId).not.toBe(legacy.body.paymentId);

    const newNumber = '000000000002';
    const newName = 'ROTATED INTEGRATION FIXTURE';
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', newNumber);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', newName);
    const rotated = await owner.start({ bookingId: newBooking.id }).expect(201);
    expect(rotated.body.bankAccount).toEqual({
      bankCode: account.bankCode,
      accountNumber: newNumber,
      accountName: newName,
    });
    expect(rotated.body.transferContent).not.toBe(bank.body.transferContent);

    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'false');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', undefined);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', undefined);
    const activeBank = await owner.hosted(qrBooking.id).expect(409);
    expect(activeBank.body.code).toBe('BANK_QR_ACTIVE');
    const read = await owner.read(qrInput).expect(200);
    expect(read.body).toEqual({
      ...bank.body,
      serverTime: read.body.serverTime,
    });
    const resumed = await owner.start(qrInput).expect(201);
    expect(resumed.body).toEqual({
      ...bank.body,
      serverTime: resumed.body.serverTime,
    });

    const originalBankBooking = await fixtures.loadBooking(qrBooking.id);
    await fixtures
      .sendIpn(
        fixtures.ipn({
          amount: bank.body.amount,
          merchantReference: bank.body.transferContent,
        }),
      )
      .expect(200, { success: true });
    expect(await fixtures.loadBooking(qrBooking.id)).toEqual(
      originalBankBooking,
    );
    expect(
      await prisma.paymentReconciliation.count({
        where: { paymentId: bank.body.paymentId },
      }),
    ).toBe(0);
    expect(await prisma.ticket.count()).toBe(0);

    await fixtures
      .sendIpn(fixtures.ipn(legacy.body))
      .expect(200, { success: true });
    expect(await fixtures.loadBooking(oldHostedBooking.id)).toMatchObject({
      status: 'CONFIRMED',
      payment: { status: 'SUCCEEDED' },
    });
    expect(await prisma.payment.count()).toBe(3);
    expect(await prisma.paymentAttempt.count()).toBe(3);
  });

  it('rejects new QR without valid account config before persisting any payment state', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', undefined);
    const error = await api(fixtures.token(scenario.customer))
      .start({ bookingId: booking.id })
      .expect(503);
    expect(error.body.code).toBe('INTERNAL_SERVER_ERROR');
    expect(await prisma.payment.count()).toBe(0);
    expect(await prisma.paymentAttempt.count()).toBe(0);
  });

  it('uses the earliest Reservation expiry and refuses an expired hold without changing its attempt', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario({ slots: 2 });
    const booking = await fixtures.createBookingHoldFixture(scenario, [1, 1]);
    const now = await databaseNow(prisma);
    const earlier = new Date(now.getTime() + 120_000);
    const reservationId = booking.items[0]!.reservation!.id;
    await prisma.reservation.update({
      where: { id: reservationId },
      data: { expiresAt: earlier },
    });

    const owner = api(fixtures.token(scenario.customer));
    const input = { bookingId: booking.id };
    const started = await owner.start(input).expect(201);
    expect(started.body.expiresAt).toBe(earlier.toISOString());
    await prisma.reservation.update({
      where: { id: reservationId },
      data: { expiresAt: new Date(now.getTime() - 60_000) },
    });
    const expired = await fixtures.loadBooking(booking.id);
    const startError = await owner.start(input).expect(409);
    expect(startError.body.code).toBe('BOOKING_HOLD_NOT_PAYABLE');
    const readError = await owner.read(input).expect(409);
    expect(readError.body.code).toBe('BOOKING_HOLD_NOT_PAYABLE');
    expect(await fixtures.loadBooking(booking.id)).toEqual(expired);
  });

  it('creates a new reference instead of reusing an expired attempt on a valid hold', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const owner = api(fixtures.token(scenario.customer));
    const input = { bookingId: booking.id };
    const first = await owner.start(input).expect(201);
    const now = await databaseNow(prisma);
    const expired = await prisma.paymentAttempt.update({
      where: { id: first.body.attemptId },
      data: { expiresAt: new Date(now.getTime() - 60_000) },
    });

    const read = await owner.read(input).expect(404);
    expect(read.body.code).toBe('BANK_QR_ATTEMPT_NOT_FOUND');
    expect(await prisma.paymentAttempt.count()).toBe(1);
    const renewed = await owner.start(input).expect(201);
    expect(renewed.body.paymentId).toBe(first.body.paymentId);
    expect(renewed.body.attemptId).not.toBe(first.body.attemptId);
    expect(renewed.body.transferContent).not.toBe(first.body.transferContent);
    expect(await prisma.paymentAttempt.count()).toBe(2);
    expect(
      await prisma.paymentAttempt.findUnique({ where: { id: expired.id } }),
    ).toEqual(expired);
  });

  it('uses database time after waiting for a Booking lock if the hold expires meanwhile', async () => {
    const { fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const owner = api(fixtures.token(scenario.customer));
    const gate = new Client({
      connectionString: assertIntegrationDatabase().href,
      connectionTimeoutMillis: 5000,
    });
    await gate.connect();
    let pending: Promise<Response> | undefined;
    try {
      const now = await databaseNow(prisma);
      const expiresAt = new Date(now.getTime() + 3000);
      await prisma.booking.update({
        where: { id: booking.id },
        data: { expiresAt },
      });
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', [
        booking.id,
      ]);
      pending = Promise.resolve(owner.start({ bookingId: booking.id }));
      void pending.catch(() => undefined);

      // Confirm the request was blocked inside a transaction before the hold expired.
      let blockedBeforeExpiry = false;
      const observationDeadline = performance.now() + 1500;
      while (!blockedBeforeExpiry && performance.now() < observationDeadline) {
        await gate.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await gate.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND xact_start < $1
           ) AS waiting`,
          [expiresAt],
        );
        blockedBeforeExpiry = rows[0]?.waiting ?? false;
        if (!blockedBeforeExpiry) await wait(10);
      }
      expect(blockedBeforeExpiry).toBe(true);
      await gate.query(
        `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM $1::timestamptz - clock_timestamp())))`,
        [expiresAt],
      );
      await gate.query('COMMIT');

      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('BOOKING_EXPIRED');
      expect(await prisma.payment.count()).toBe(0);
      expect(await prisma.paymentAttempt.count()).toBe(0);
    } finally {
      await gate.query('ROLLBACK');
      await pending?.catch(() => undefined);
      await gate.end();
    }
  });
});
