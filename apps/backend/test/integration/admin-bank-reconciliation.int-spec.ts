import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AdminTransactionsModule } from '../../src/admin-transactions/admin-transactions.module.js';
import {
  AuditAction,
  AuditEntityType,
} from '../../src/audit/audit.constants.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { SepayBankMonitorService } from '../../src/payments/sepay-bank-monitor.service.js';
import { SepayBankPaymentService } from '../../src/payments/sepay-bank-payment.service.js';
import { contendOnRow } from './helpers/concurrency.js';
import { integrationSuite } from './helpers/test-app.js';

const root = '/api/v1/admin/bank-transactions';
const account = '000000010601';
const fingerprint = 'a'.repeat(64);

describe('Admin Bank reconciliation (PostgreSQL)', () => {
  const context = integrationSuite([AdminTransactionsModule]);

  beforeEach(() => {
    vi.stubEnv('SEPAY_BANK_QR_ENABLED', 'true');
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', account);
    vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NAME', 'GOBOOK TEST FIXTURE');
  });
  afterEach(() => vi.unstubAllEnvs());

  async function setup(
    overrides: Partial<Prisma.PaymentProviderTransactionUncheckedCreateInput> = {},
  ) {
    const { app, fixtures, prisma } = context();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createBookingHoldFixture(scenario);
    const checkout = await app
      .get(PaymentsService)
      .initiateBankQr(scenario.customer.id, booking.id);
    const admin = await fixtures.createAdmin();
    const row = await prisma.paymentProviderTransaction.create({
      data: {
        provider: 'SEPAY',
        providerTransactionId: '106000001',
        direction: 'IN',
        bankCode: 'TPBank',
        accountNumber: account,
        amount: BigInt(checkout.amount),
        status: 'UNMATCHED',
        transactedAt: new Date(),
        deliveryFingerprint: fingerprint,
        matchingReason: 'REFERENCE_MISSING',
        bankReference: 'M06-FIXTURE',
        ...overrides,
      },
    });
    return {
      booking,
      checkout,
      row,
      admin,
      http: request(app.getHttpServer()),
      adminToken: fixtures.token(admin),
      customerToken: fixtures.token(scenario.customer),
    };
  }

  function auditEvents(id: string) {
    return context().prisma.auditLog.findMany({
      where: { entityType: AuditEntityType.BANK_TRANSACTION, entityId: id },
    });
  }

  it('enforces admin authorization and reveals only masked, allowlisted investigation information', async () => {
    const { prisma } = context();
    const { row, http, adminToken, customerToken, checkout } = await setup({
      subAccount: 'SECRET-SUB-FIXTURE',
      bankReference: `REF-SECRET-SUB-FIXTURE-${account}`,
      paymentCode: `PAY${account}`,
      transferContent: `SYNTHETIC PRIVATE MEMO GBQ0123456789ABCDEF0123 GBQ${account}${'A'.repeat(8)}`,
      redactedPayload: { eventNote: 'PRIVATE-METADATA' },
    });
    const path = `${root}/${row.id}`;
    await http.get(root).expect(401);
    await http.get(path).auth(customerToken, { type: 'bearer' }).expect(403);
    await http
      .post(`${path}/match`)
      .auth(customerToken, { type: 'bearer' })
      .send({ attemptId: checkout.attemptId, reason: 'Denied' })
      .expect(403);
    await http
      .post(`${path}/resolve`)
      .auth(customerToken, { type: 'bearer' })
      .send({ reason: 'Denied' })
      .expect(403);
    await http
      .get(`${root}/${randomUUID()}`)
      .auth(adminToken, { type: 'bearer' })
      .expect(404);
    await http
      .get(root)
      .auth(adminToken, { type: 'bearer' })
      .query({
        status: 'UNMATCHED',
        search: row.providerTransactionId,
        limit: 1,
      })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          total: 1,
          page: 1,
          limit: 1,
          totalPages: 1,
          data: [
            {
              id: row.id,
              status: 'UNMATCHED',
              accountNumberMasked: '••••0601',
            },
          ],
        });
      });
    await prisma.paymentProviderTransactionConflict.create({
      data: {
        bankTransactionId: row.id,
        deliveryFingerprint: 'b'.repeat(64),
        facts: {
          direction: 'IN',
          amount: '123',
          currency: 'VND',
          accountNumber: account,
        },
      },
    });
    const result = await http
      .get(path)
      .auth(adminToken, { type: 'bearer' })
      .expect(200);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.body).toMatchObject({
      accountNumberMasked: '••••0601',
      subAccountMasked: '••••TURE',
      bankReference: null,
      paymentCode: null,
      transferReferences: ['GBQ0123456789ABCDEF0123'],
      conflictCount: 1,
      conflicts: [{ amount: '123', currency: 'VND', direction: 'IN' }],
      canMatch: false,
      canResolve: true,
    });
    const body = JSON.stringify(result.body);
    for (const privateValue of [
      account,
      fingerprint,
      'SECRET-SUB-FIXTURE',
      'SYNTHETIC PRIVATE MEMO',
      'PRIVATE-METADATA',
    ]) {
      expect(body).not.toContain(privateValue);
    }
  });

  it('matches an explicitly reviewed missing reference once with complete entitlements and an actor audit', async () => {
    const { prisma, fixtures } = context();
    const { row, booking, checkout, http, admin, adminToken } = await setup();
    const send = (attemptId: string, reason: string) =>
      http
        .post(`${root}/${row.id.toUpperCase()}/match`)
        .auth(adminToken, { type: 'bearer' })
        .send({ attemptId, reason });
    await send(checkout.attemptId, '   ').expect(400);
    await send(
      checkout.attemptId.toUpperCase(),
      `Shared statement corroborates the receipt on ${account}`,
    )
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'MATCHED',
          matchingReason: 'MANUAL_MATCH',
          matchedAttemptId: checkout.attemptId,
          appliedPaymentId: checkout.paymentId,
          conflictCount: 0,
          canMatch: false,
          canResolve: false,
        });
        expect(body.audit).toHaveLength(1);
        expect(body.audit[0]).toMatchObject({
          actorUserId: admin.id,
          action: AuditAction.BANK_TRANSACTION_MATCHED,
        });
        expect(JSON.stringify(body)).not.toContain(account);
      });
    await send(checkout.attemptId, 'Retry after response lost').expect(200);
    const other = await fixtures.createScenario();
    const otherBooking = await fixtures.createBookingHoldFixture(other);
    const otherQr = await context()
      .app.get(PaymentsService)
      .initiateBankQr(other.customer.id, otherBooking.id);
    await send(otherQr.attemptId, 'Incompatible replay target')
      .expect(409)
      .expect(({ body }) =>
        expect(body.code).toBe('BANK_TRANSACTION_ALREADY_APPLIED'),
      );
    expect(await fixtures.loadBooking(booking.id)).toMatchObject({
      status: 'CONFIRMED',
      payment: { status: 'SUCCEEDED' },
    });
    expect(
      await prisma.ticket.count({
        where: { bookingItem: { bookingId: booking.id } },
      }),
    ).toBe(1);
    expect(await auditEvents(row.id)).toHaveLength(1);
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: row.id },
      }),
    ).toMatchObject({
      providerTransactionId: row.providerTransactionId,
      deliveryFingerprint: fingerprint,
      amount: row.amount,
      bankReference: row.bankReference,
    });
    await prisma.paymentProviderTransactionConflict.create({
      data: {
        bankTransactionId: row.id,
        deliveryFingerprint: 'c'.repeat(64),
        facts: { amount: '99' },
      },
    });
    await http
      .post(`${root}/${row.id}/resolve`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        reason: 'Reviewed contradictory evidence after prior application',
      })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'MATCHED',
          conflictCount: 1,
          appliedPaymentId: checkout.paymentId,
          resolvedAt: expect.any(String),
        });
      });
    await send(
      checkout.attemptId,
      'Stable retry after discrepancy resolution',
    ).expect(200);
    expect(await auditEvents(row.id)).toHaveLength(2);
  });

  it('does not allow explicit reference binding to bypass exact amount, account or hold expiry', async () => {
    const { prisma, fixtures } = context();
    const { row, checkout, booking, http, adminToken } = await setup();
    const send = () =>
      http
        .post(`${root}/${row.id}/match`)
        .auth(adminToken, { type: 'bearer' })
        .send({
          attemptId: checkout.attemptId,
          reason: 'Investigated the transfer',
        });
    await prisma.paymentProviderTransaction.update({
      where: { id: row.id },
      data: { amount: row.amount - 1n },
    });
    await send()
      .expect(409)
      .expect(({ body }) => expect(body.code).toBe('AMOUNT_MISMATCH'));
    await prisma.paymentProviderTransaction.update({
      where: { id: row.id },
      data: { amount: row.amount, accountNumber: '000000020602' },
    });
    await send()
      .expect(409)
      .expect(({ body }) =>
        expect(body.code).toBe('RECEIVING_ACCOUNT_MISMATCH'),
      );
    await prisma.paymentProviderTransaction.update({
      where: { id: row.id },
      data: { accountNumber: account },
    });
    await fixtures.backdate(booking.id);
    await send()
      .expect(409)
      .expect(({ body }) => expect(body.code).toBe('HOLD_EXPIRED'));
    await prisma.paymentProviderTransactionConflict.create({
      data: {
        bankTransactionId: row.id,
        deliveryFingerprint: 'e'.repeat(64),
        facts: { amount: '101' },
      },
    });
    await send()
      .expect(409)
      .expect(({ body }) =>
        expect(body.code).toBe('BANK_TRANSACTION_DELIVERY_CONFLICT'),
      );
    expect(await auditEvents(row.id)).toHaveLength(0);
    expect(await fixtures.loadBooking(booking.id)).toMatchObject({
      status: 'PENDING_PAYMENT',
      payment: { status: 'PENDING' },
    });
    expect(await prisma.ticket.count()).toBe(0);
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: row.id },
      }),
    ).toMatchObject({ status: 'UNMATCHED', appliedPaymentId: null });
  });

  it('records one audit-only resolution and reopens review for new conflict evidence', async () => {
    const { prisma, fixtures } = context();
    const { row, booking, checkout, http, admin, adminToken } = await setup();
    const send = () =>
      http
        .post(`${root}/${row.id}/resolve`)
        .auth(adminToken, { type: 'bearer' })
        .send({
          reason: 'Reconciled with original statement, no matching booking',
        });
    await send()
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'UNMATCHED',
          appliedPaymentId: null,
          resolvedAt: expect.any(String),
          canMatch: false,
          canResolve: false,
          audit: [
            {
              action: AuditAction.BANK_TRANSACTION_RESOLVED,
              actorUserId: admin.id,
            },
          ],
        });
      });
    await send().expect(200);
    await http
      .post(`${root}/${row.id}/match`)
      .auth(adminToken, { type: 'bearer' })
      .send({ attemptId: checkout.attemptId, reason: 'Already resolved' })
      .expect(409)
      .expect(({ body }) =>
        expect(body.code).toBe('BANK_TRANSACTION_REVIEW_RESOLVED'),
      );
    expect(await auditEvents(row.id)).toHaveLength(1);
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: row.id },
      }),
    ).toEqual(row);
    expect(await fixtures.loadBooking(booking.id)).toMatchObject({
      status: 'PENDING_PAYMENT',
      payment: { status: 'PENDING' },
    });
    await prisma.paymentProviderTransactionConflict.create({
      data: {
        bankTransactionId: row.id,
        deliveryFingerprint: 'd'.repeat(64),
        facts: { currency: 'VND' },
      },
    });
    await http
      .get(`${root}/${row.id}`)
      .auth(adminToken, { type: 'bearer' })
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({
          resolvedAt: null,
          canResolve: true,
          conflictCount: 1,
        }),
      );
    await send().expect(200);
    expect(await auditEvents(row.id)).toHaveLength(2);
  });

  it('uses the same resolution when the transaction UUID casing changes', async () => {
    const { app, prisma } = context();
    const { row, checkout, http, adminToken } = await setup({
      id: 'abcdef01-2345-4678-9012-abcdef345678',
    });
    const monitor = app.get(SepayBankMonitorService);
    const authorize = { type: 'bearer' } as const;
    const resolve = (id: string) =>
      http
        .post(`${root}/${id}/resolve`)
        .auth(adminToken, authorize)
        .send({ reason: 'Reconciled with the original statement' })
        .expect(200);

    const first = await resolve(row.id.toUpperCase());
    const samePathReplay = await resolve(row.id.toUpperCase());
    const detail = await http
      .get(`${root}/${row.id}`)
      .auth(adminToken, authorize)
      .expect(200);
    const list = await http.get(root).auth(adminToken, authorize).expect(200);
    const snapshot = await monitor.collect();
    const match = await http
      .post(`${root}/${row.id}/match`)
      .auth(adminToken, authorize)
      .send({ attemptId: checkout.attemptId, reason: 'Already resolved' });
    const replay = await resolve(row.id);
    const audit = await prisma.auditLog.findMany({
      where: { action: AuditAction.BANK_TRANSACTION_RESOLVED },
      select: { entityId: true },
    });

    expect(first.body.resolvedAt).toEqual(expect.any(String));
    const resolution = {
      id: row.id,
      resolvedAt: first.body.resolvedAt,
      canResolve: false,
    };
    expect({
      detail: detail.body,
      list: list.body,
      snapshot,
      match: { status: match.status, code: match.body.code },
      samePathReplay: samePathReplay.body,
      replay: replay.body,
      audit,
    }).toMatchObject({
      detail: { ...resolution, audit: first.body.audit },
      list: { data: [{ id: row.id, resolvedAt: resolution.resolvedAt }] },
      snapshot: { unresolvedExceptionCount: 0 },
      match: { status: 409, code: 'BANK_TRANSACTION_REVIEW_RESOLVED' },
      samePathReplay: { ...resolution, audit: first.body.audit },
      replay: { ...resolution, audit: first.body.audit },
      audit: [{ entityId: row.id }],
    });
  });

  it('serializes manual application and an unapplied bank refund on the same transfer', async () => {
    const { prisma } = context();
    const { row, checkout, http, adminToken } = await setup();
    const path = `${root}/${row.id}`;
    const race = await contendOnRow('payment_provider_transactions', row.id, [
      async () =>
        http.post(`${path}/match`).auth(adminToken, { type: 'bearer' }).send({
          attemptId: checkout.attemptId,
          reason: 'Matched after statement review',
        }),
      async () =>
        http
          .post(`${path}/refunds`)
          .auth(adminToken, { type: 'bearer' })
          .set('Idempotency-Key', randomUUID())
          .send({
            amount: checkout.amount,
            reasonNote: 'Return after statement review',
          }),
    ]);
    const [match, refund] = race;
    const current = await prisma.paymentProviderTransaction.findUniqueOrThrow({
      where: { id: row.id },
      include: { bankRefunds: true },
    });
    if (match?.status === 200) {
      expect(refund?.status).toBe(409);
      expect(current).toMatchObject({
        status: 'MATCHED',
        appliedPaymentId: checkout.paymentId,
        bankRefunds: [],
      });
    } else {
      expect(match).toMatchObject({
        status: 409,
        body: { code: 'BANK_REFUND_RESERVED' },
      });
      expect(refund?.status).toBe(201);
      expect(current).toMatchObject({
        status: 'UNMATCHED',
        appliedPaymentId: null,
        bankRefunds: [{ status: 'PENDING', amount: row.amount }],
      });
    }
  });

  it('blocks automatic application if an unconsumed transfer already has reserved refund funds', async () => {
    const { prisma, app } = context();
    const { row, checkout } = await setup();
    await prisma.$transaction([
      prisma.paymentProviderTransaction.update({
        where: { id: row.id },
        data: { status: 'RECEIVED', paymentCode: checkout.transferContent },
      }),
      prisma.bankRefund.create({
        data: {
          bankTransactionId: row.id,
          idempotencyKey: randomUUID(),
          kind: 'FULL',
          amount: row.amount,
        },
      }),
    ]);
    await app.get(SepayBankPaymentService).processTransaction(row.id);
    expect(
      await prisma.paymentProviderTransaction.findUniqueOrThrow({
        where: { id: row.id },
      }),
    ).toMatchObject({
      status: 'MANUAL_REVIEW',
      matchingReason: 'BANK_REFUND_RESERVED',
      appliedPaymentId: null,
    });
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: checkout.paymentId },
      }),
    ).toMatchObject({ status: 'PENDING' });
    expect(await prisma.ticket.count()).toBe(0);
  });
});
