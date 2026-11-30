import { createHmac } from 'node:crypto';
import request from 'supertest';
import { logger } from '../../src/observability/logger.js';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { integrationSuite } from './helpers/test-app.js';

const bankWebhookPath = '/api/v1/webhooks/sepay/bank-transactions';
const gatewayWebhookPath = '/api/v1/webhooks/sepay/ipn';
const secret = 'synthetic-bank-hook-key-for-integration-tests';
const gatewaySecret = 'integration-only-ipn-secret';
const accountNumber = '000000000001';
const paymentCode = 'GBQ0123456789ABCDEF0123';
const longId = '9007199254740993';
const privateDescription = 'Mô tả riêng tư không lưu từ ngân hàng';
const privateContent = 'Nội dung riêng tư trước mã đối soát';

function wire(
  fields: Record<string, unknown> = {},
  id = longId,
  amount = '250000',
): string {
  const json = JSON.stringify(
    {
      gateway: 'TPBank',
      transactionDate: '2026-11-29 09:30:15',
      accountNumber,
      subAccount: '',
      code: paymentCode,
      content: `${privateContent} ${paymentCode}`,
      description: privateDescription,
      transferType: 'in',
      accumulated: 1200000,
      referenceCode: 'SYNTHETIC-BANK-TRACE',
      ...fields,
    },
    null,
    2,
  );
  // Use number tokens on the wire without going through a JS Number.
  return json.replace(
    '{\n',
    `{\n  "id": ${id},\n  "transferAmount": ${amount},\n`,
  );
}

function signature(timestamp: string, bytes: string, key = secret): string {
  const digest = createHmac('sha256', key)
    .update(`${timestamp}.`)
    .update(bytes, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

const nowSeconds = () => String(Math.floor(Date.now() / 1000));

describe('SePay Bank Transaction Webhook integration', () => {
  const context = integrationSuite();

  beforeEach(() => vi.stubEnv('SEPAY_BANK_WEBHOOK_SECRET', secret));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function post(
    body: string,
    media = 'application/json',
    path = bankWebhookPath,
  ) {
    return request(context().app.getHttpServer())
      .post(path)
      .type(media)
      .send(body);
  }

  function signed(
    body: string,
    options: {
      timestamp?: string;
      key?: string;
      signedBytes?: string;
      media?: string;
      path?: string;
    } = {},
  ) {
    const timestamp = options.timestamp ?? nowSeconds();
    return post(body, options.media, options.path)
      .set('X-SePay-Timestamp', timestamp)
      .set(
        'X-SePay-Signature',
        signature(timestamp, options.signedBytes ?? body, options.key),
      );
  }

  it('accepts the signed raw UTF-8 and preserves integer tokens and canonical fields before ACK', async () => {
    const { prisma } = context();
    const body = ` ${wire({ gateway: ' tPb ', content: `${privateContent} ${paymentCode.toLowerCase()}` })}\n`;
    const timestamp = nowSeconds();
    const logs = vi.spyOn(logger, 'emit');
    await signed(body, {
      timestamp,
      media: 'application/json; charset=utf-8',
    }).expect(201, { success: true });

    const row = await prisma.paymentProviderTransaction.findFirstOrThrow({
      where: { provider: 'SEPAY', providerTransactionId: longId },
    });
    expect(row).toMatchObject({
      status: 'UNMATCHED',
      direction: 'IN',
      bankCode: 'TPBank',
      accountNumber,
      subAccount: null,
      amount: 250_000n,
      currency: 'VND',
      bankReference: 'SYNTHETIC-BANK-TRACE',
      paymentCode,
      transferContent: paymentCode,
      transactedAt: new Date('2026-11-29T02:30:15.000Z'),
      matchedAttemptId: null,
      appliedPaymentId: null,
    });
    const saved = JSON.stringify(
      { row, logs: logs.mock.calls },
      (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
    );
    for (const sensitive of [
      privateDescription,
      privateContent,
      JSON.stringify(body),
      secret,
      signature(timestamp, body),
      'accumulated',
    ]) {
      expect(saved).not.toContain(sensitive);
    }
    expect(JSON.stringify(logs.mock.calls)).not.toContain(accountNumber);

    const adjacentId = '9007199254740992';
    await signed(wire({}, adjacentId, '9223372036854775807')).expect(201, {
      success: true,
    });
    const adjacent = await prisma.paymentProviderTransaction.findFirstOrThrow({
      where: { provider: 'SEPAY', providerTransactionId: adjacentId },
    });
    expect(adjacent.amount).toBe(9_223_372_036_854_775_807n);
    expect(adjacent.id).not.toBe(row.id);
  });

  it('rejects missing, altered, stale, future and cross-channel authentication without writes', async () => {
    const { prisma } = context();
    const body = wire();
    const timestamp = nowSeconds();
    await post(body).expect(401);
    await post('{"id":').expect(401);
    await post(body).set('X-Secret-Key', gatewaySecret).expect(401);
    await post(body)
      .set('X-SePay-Timestamp', timestamp)
      .set('X-SePay-Signature', 'sha256=not-hex')
      .expect(401);
    await signed(body, { key: gatewaySecret }).expect(401);
    await signed(body, { signedBytes: `${body} ` }).expect(401);
    await signed(body, { timestamp: String(Number(timestamp) - 600) }).expect(
      401,
    );
    await signed(body, { timestamp: String(Number(timestamp) + 600) }).expect(
      401,
    );
    await signed(body, { path: gatewayWebhookPath }).expect(401);
    expect(await prisma.paymentProviderTransaction.count()).toBe(0);
    expect(await prisma.paymentProviderTransactionConflict.count()).toBe(0);
    expect(await prisma.paymentReconciliation.count()).toBe(0);
  });

  it('returns a retryable error if the separate Bank Webhook secret is unavailable', async () => {
    const { prisma } = context();
    vi.stubEnv('SEPAY_BANK_WEBHOOK_SECRET', undefined);
    const response = await signed(wire()).expect(503);
    expect(response.body).not.toHaveProperty('success');
    expect(await prisma.paymentProviderTransaction.count()).toBe(0);
  });

  it('rejects authenticated invalid event data, unsupported media and oversized bodies', async () => {
    const { prisma } = context();
    const invalid = [
      ['malformed JSON', '{"id":'],
      ['array event', '[]'],
      ['fractional transaction ID', wire({}, '1.5')],
      ['quoted transaction ID', wire({}, '"123"')],
      ['exponent transaction ID', wire({}, '1e3')],
      ['long transaction ID', wire({}, '1'.repeat(129))],
      ['zero transfer amount', wire({}, longId, '0')],
      ['negative transfer amount', wire({}, longId, '-1')],
      ['fractional transfer amount', wire({}, longId, '9.5')],
      ['overflow transfer amount', wire({}, longId, '9223372036854775808')],
      ['rollover date', wire({ transactionDate: '2026-02-30 09:30:15' })],
      [
        'unsupported date format',
        wire({ transactionDate: '2026-11-29T09:30:15Z' }),
      ],
      ['invalid direction', wire({ transferType: 'transfer' })],
      ['invalid account', wire({ accountNumber: 'not-a-bank-account' })],
      ['lone surrogate in transfer content', wire({ content: '\ud800' })],
      ['payment code with expanding Unicode', wire({ code: 'ß'.repeat(64) })],
    ] as const;
    for (const [label, body] of invalid) {
      const response = await signed(body);
      expect(response.status, label).toBe(400);
      expect(response.body.code, label).toBe('INVALID_BANK_TRANSACTION');
      expect(response.body, label).not.toHaveProperty('success');
    }
    await signed(wire(), { media: 'text/plain' }).expect(415);
    await signed(wire()).set('Content-Encoding', 'gzip').expect(415);
    await signed(wire({ content: ' '.repeat(64 * 1024) })).expect(413);
    expect(await prisma.paymentProviderTransaction.count()).toBe(0);
    expect(await prisma.paymentProviderTransactionConflict.count()).toBe(0);
  });

  it('persists a single receipt across concurrent retries and retains only allowlisted conflict facts', async () => {
    const { prisma } = context();
    const body = wire();
    await Promise.all(
      Array.from({ length: 6 }, () =>
        signed(body).expect(201, { success: true }),
      ),
    );
    await signed(
      `\n${wire({ description: 'ignored replay description', accumulated: 10 })}\n`,
    ).expect(201, { success: true });
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
    expect(await prisma.paymentProviderTransactionConflict.count()).toBe(0);
    const original = await prisma.paymentProviderTransaction.findFirstOrThrow();

    const conflicting = wire(
      {
        accountNumber: '000000000002',
        description: 'sensitive conflict description',
      },
      longId,
      '250001',
    );
    await Promise.all(
      Array.from({ length: 4 }, () =>
        signed(conflicting).expect(201, { success: true }),
      ),
    );
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
    const conflicts =
      await prisma.paymentProviderTransactionConflict.findMany();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.bankTransactionId).toBe(original.id);
    expect(conflicts[0]?.facts).toEqual({
      direction: 'IN',
      amount: '250001',
      currency: 'VND',
    });
    expect(
      await prisma.paymentProviderTransaction.findUnique({
        where: { id: original.id },
      }),
    ).toEqual(original);
  });

  it('stores an outgoing transfer with no payment code or content reference for review', async () => {
    const { prisma } = context();
    await signed(
      wire({
        code: null,
        content: 'Text with no booking reference',
        transferType: 'out',
        subAccount: '',
        referenceCode: '',
      }),
    ).expect(201, { success: true });
    const transaction =
      await prisma.paymentProviderTransaction.findFirstOrThrow();
    expect(transaction).toMatchObject({
      direction: 'OUT',
      status: 'WRONG_DIRECTION',
      paymentCode: null,
      transferContent: null,
      subAccount: null,
      bankReference: null,
      matchedAttemptId: null,
      appliedPaymentId: null,
    });
  });

  it('does not ACK a failed ledger write and durably accepts the following retry', async () => {
    const { prisma } = context();
    await prisma.$executeRaw`
      CREATE FUNCTION test_m03_reject_webhook_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.provider_transaction_id = '9007199254740993' THEN
          RAISE EXCEPTION 'Synthetic Bank Webhook persistence failure';
        END IF;
        RETURN NEW;
      END;
      $$
    `;
    try {
      await prisma.$executeRaw`
        CREATE TRIGGER test_m03_reject_webhook_receipt BEFORE INSERT ON payment_provider_transactions
        FOR EACH ROW EXECUTE FUNCTION test_m03_reject_webhook_receipt()
      `;
      const failed = await signed(wire());
      expect([500, 503]).toContain(failed.status);
      expect(failed.body).not.toHaveProperty('success');
      expect(await prisma.paymentProviderTransaction.count()).toBe(0);
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS test_m03_reject_webhook_receipt ON payment_provider_transactions`;
      await prisma.$executeRaw`DROP FUNCTION test_m03_reject_webhook_receipt()`;
    }
    await signed(wire()).expect(201, { success: true });
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
  });

  it('does not reapply the same valid Bank QR receipt', async () => {
    const { app, fixtures, prisma } = context();
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', accountNumber);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', 'GOBOOK INTEGRATION FIXTURE');
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const checkout = await app
      .get(PaymentsService)
      .initiateBankQr(scenario.customer.id, booking.id);
    const transactedAtInVietnam = new Date(Date.now() + 7 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const body = wire(
      {
        code: checkout.transferContent,
        content: checkout.transferContent,
        transactionDate: transactedAtInVietnam,
      },
      longId,
      checkout.amount,
    );

    await signed(body).expect(201, { success: true });
    const confirmed = await fixtures.loadBooking(booking.id);
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      payment: { status: 'SUCCEEDED' },
    });
    await signed(body).expect(201, { success: true });
    expect(await prisma.paymentProviderTransaction.count()).toBe(1);
    expect(await fixtures.loadBooking(booking.id)).toEqual(confirmed);
    expect(await prisma.ticket.count()).toBe(1);
    expect(await prisma.refund.count()).toBe(0);
  });
});
