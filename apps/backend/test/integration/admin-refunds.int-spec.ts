import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AuditService } from '../../src/audit/audit.service.js';
import { RefundService } from '../../src/refunds/refund.service.js';
import { integrationSuite } from './helpers/test-app.js';

const principalNumber = '000000000001';
const refPath = '/api/v1/admin/refunds';
const bankPath = '/api/v1/admin/bank-transactions';

describe('Admin manual refunds (PostgreSQL)', () => {
  const context = integrationSuite();

  beforeEach(() => vi.stubEnv('SEPAY_BANK_QR_ACCOUNT_NUMBER', principalNumber));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function operators() {
    const { app, fixtures } = context();
    const actor = await fixtures.createAdmin();
    const executor = await fixtures.createAdmin();
    const server = request(app.getHttpServer());
    const approve = (refundId: string, source = 'PAYMENT') =>
      server
        .post(`${refPath}/${refundId}/approve?source=${source}`)
        .auth(fixtures.token(actor), { type: 'bearer' })
        .send({});
    const complete = (refundId: string, body: object, source = 'PAYMENT') =>
      server
        .post(`${refPath}/${refundId}/complete?source=${source}`)
        .auth(fixtures.token(executor), { type: 'bearer' })
        .send(body);
    const bankRefund = (
      bankTransactionId: string,
      amount: string,
      key: string,
    ) =>
      server
        .post(`${bankPath}/${bankTransactionId}/refunds`)
        .auth(fixtures.token(actor), { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send({ amount });
    return { actor, executor, server, approve, complete, bankRefund };
  }

  async function incoming(
    fields: {
      id?: string;
      accountNumber?: string;
      direction?: 'IN' | 'OUT';
      deliveryFingerprint?: string | null;
    } = {},
  ) {
    const { prisma } = context();
    return prisma.paymentProviderTransaction.create({
      data: {
        provider: 'SEPAY',
        providerTransactionId: randomUUID(),
        direction: 'IN',
        status: 'UNMATCHED',
        bankCode: 'TPBank',
        accountNumber: principalNumber,
        deliveryFingerprint: 'a'.repeat(64),
        amount: 250_000n,
        transactedAt: new Date(),
        ...fields,
      },
    });
  }

  it('requires Admin and keeps approval separate from an evidenced Payment refund', async () => {
    const { app, prisma, fixtures } = context();
    const { actor, executor, server, approve, complete } = await operators();
    const scenario = await fixtures.createScenario();
    const booking = await fixtures.createConfirmedReservationFixture(scenario);
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { bookingId: booking.id },
    });
    const refund = await app.get(RefundService).createRefundObligation({
      paymentId: payment.id,
      amount: 25_000n,
      reason: 'MANUAL_ADJUSTMENT',
      idempotencyKey: randomUUID(),
    });
    await server.get(refPath).expect(401);
    await server
      .get(refPath)
      .auth(fixtures.token(scenario.customer), { type: 'bearer' })
      .expect(403);
    await server
      .post(`${refPath}/${refund.id}/approve`)
      .auth(fixtures.token(scenario.customer), { type: 'bearer' })
      .expect(403);

    const proof = {
      transferReference: 'FIXTURE-TRANSFER-001',
      evidenceNote: 'Synthetic transfer evidence',
    };
    const premature = await complete(refund.id, proof).expect(409);
    expect(premature.body.code).toBe('REFUND_APPROVAL_REQUIRED');
    const approved = await approve(refund.id).expect(200);
    expect(approved.body).toMatchObject({
      source: 'PAYMENT',
      status: 'PENDING',
      paymentId: payment.id,
      approvedByUserId: actor.id,
      approvedAt: expect.any(String),
      succeededAt: null,
      executedByUserId: null,
      transferReference: null,
    });
    expect((await approve(refund.id).expect(200)).body).toEqual(approved.body);
    await complete(refund.id, { transferReference: '  ' }).expect(400);
    const completed = await complete(refund.id, proof).expect(200);
    expect(completed.body).toMatchObject({
      status: 'SUCCEEDED',
      approvedByUserId: actor.id,
      executedByUserId: executor.id,
      succeededAt: expect.any(String),
      ...proof,
    });
    expect((await complete(refund.id, proof).expect(200)).body).toEqual(
      completed.body,
    );
    const mismatch = await complete(refund.id, {
      ...proof,
      transferReference: 'FIXTURE-TRANSFER-002',
    }).expect(409);
    expect(mismatch.body.code).toBe('REFUND_EVIDENCE_CONFLICT');

    const list = await server
      .get(`${refPath}?status=SUCCEEDED`)
      .auth(fixtures.token(actor), { type: 'bearer' })
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(list.body.items).toEqual([completed.body]);
    expect(
      (
        await server
          .get(`${refPath}/${refund.id}`)
          .auth(fixtures.token(actor), { type: 'bearer' })
          .expect(200)
      ).body,
    ).toEqual(completed.body);

    const audit = await prisma.auditLog.findMany({
      where: { entityId: refund.id },
      select: { action: true, actorUserId: true, metadata: true },
    });
    expect(audit).toHaveLength(2);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'REFUND_APPROVED',
          actorUserId: actor.id,
        }),
        expect.objectContaining({
          action: 'REFUND_TRANSFER_RECORDED',
          actorUserId: executor.id,
        }),
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain(proof.transferReference);
    expect(JSON.stringify(audit)).not.toContain(proof.evidenceNote);
  });

  it('reserves at most the incoming funds under concurrent Bank refund requests', async () => {
    const { prisma } = context();
    const { bankRefund, approve, complete, actor, executor } =
      await operators();
    const receipt = await incoming();
    const requests = [
      { amount: '150000', key: randomUUID() },
      { amount: '175000', key: randomUUID() },
    ];
    const results = await Promise.all(
      requests.map(({ amount, key }) => bankRefund(receipt.id, amount, key)),
    );
    expect(
      results.map(({ status }) => status).sort((left, right) => left - right),
    ).toEqual([201, 409]);
    const index = results.findIndex((result) => result.status === 201);
    const winning = results[index]!;
    const { amount, key } = requests[index]!;
    expect(winning.body).toMatchObject({
      source: 'BANK_TRANSACTION',
      status: 'PENDING',
      paymentId: null,
      bankTransactionId: receipt.id,
      kind: 'PARTIAL',
      amount,
    });
    expect(
      (await bankRefund(receipt.id, amount, key).expect(201)).body,
    ).toEqual(winning.body);
    expect((await bankRefund(receipt.id, '1', key).expect(409)).body.code).toBe(
      'IDEMPOTENCY_KEY_CONFLICT',
    );

    await approve(winning.body.id, 'BANK_TRANSACTION').expect(200);
    await complete(
      winning.body.id,
      { transferReference: 'FIXTURE-BANK-PARTIAL' },
      'BANK_TRANSACTION',
    ).expect(200);
    const remainder = await bankRefund(
      receipt.id,
      (250_000n - BigInt(amount)).toString(),
      randomUUID(),
    ).expect(201);
    expect(remainder.body.kind).toBe('FULL');
    expect(
      (await bankRefund(receipt.id, '1', randomUUID()).expect(409)).body.code,
    ).toBe('REFUND_AMOUNT_EXCEEDS_REMAINING');
    const recorded = await prisma.bankRefund.findUniqueOrThrow({
      where: { id: winning.body.id },
    });
    expect(recorded).toMatchObject({
      approvedByUserId: actor.id,
      executedByUserId: executor.id,
      status: 'SUCCEEDED',
    });
    expect(
      await prisma.bankRefund.count({
        where: { bankTransactionId: receipt.id },
      }),
    ).toBe(2);
    expect(
      await prisma.auditLog.count({ where: { entityId: winning.body.id } }),
    ).toBe(3);
    expect(await prisma.payment.count()).toBe(0);
  });

  it('replays a Bank refund when the transaction UUID casing changes', async () => {
    const { prisma } = context();
    const { bankRefund } = await operators();
    const receipt = await incoming({
      id: 'abcdef12-3456-4789-9012-abcdef345678',
    });
    const key = randomUUID();

    const original = await bankRefund(
      receipt.id.toUpperCase(),
      '1000',
      key,
    ).expect(201);
    const replay = await bankRefund(receipt.id, '1000', key).expect(201);
    const uppercaseReplay = await bankRefund(
      receipt.id.toUpperCase(),
      '1000',
      key,
    ).expect(201);

    expect(replay.body).toEqual(original.body);
    expect(uppercaseReplay.body).toEqual(original.body);
    expect(await prisma.bankRefund.count()).toBe(1);
  });

  it('does not create a refund for an unknown receiving account, outgoing transfer or unverified receipt', async () => {
    const { prisma } = context();
    const { bankRefund } = await operators();
    for (const fields of [
      { accountNumber: '000000000099' },
      { direction: 'OUT' },
      { deliveryFingerprint: null },
    ] as const) {
      const receipt = await incoming(fields);
      expect(
        (await bankRefund(receipt.id, '1000', randomUUID()).expect(409)).body
          .code,
      ).toBe('BANK_TRANSACTION_NOT_REFUNDABLE');
    }
    expect(await prisma.bankRefund.count()).toBe(0);
  });

  it('blocks Bank refund reservation and completion when the receipt has conflicting provider data', async () => {
    const { prisma } = context();
    const { bankRefund, approve, complete } = await operators();
    const recordConflict = (bankTransactionId: string) =>
      prisma.paymentProviderTransactionConflict.create({
        data: {
          bankTransactionId,
          deliveryFingerprint: 'b'.repeat(64),
          facts: { direction: 'IN', amount: '240000', currency: 'VND' },
        },
      });
    const conflicting = await incoming();
    await recordConflict(conflicting.id);
    const rejected = await bankRefund(
      conflicting.id,
      '1000',
      randomUUID(),
    ).expect(409);
    expect(rejected.body.code).toBe('BANK_TRANSACTION_NOT_REFUNDABLE');
    expect(await prisma.bankRefund.count()).toBe(0);

    const receipt = await incoming();
    const reserved = await bankRefund(receipt.id, '1000', randomUUID()).expect(
      201,
    );
    const refundId: string = reserved.body.id;
    await approve(refundId, 'BANK_TRANSACTION').expect(200);
    await recordConflict(receipt.id);
    const blocked = await complete(
      refundId,
      { transferReference: 'FIXTURE-UNRECORDED-TRANSFER' },
      'BANK_TRANSACTION',
    ).expect(409);
    expect(blocked.body.code).toBe('BANK_TRANSACTION_NOT_REFUNDABLE');
    expect(
      await prisma.bankRefund.findUniqueOrThrow({ where: { id: refundId } }),
    ).toMatchObject({
      status: 'PENDING',
      approvedAt: expect.any(Date),
      succeededAt: null,
      executedByUserId: null,
      transferReference: null,
    });
    expect(await prisma.auditLog.count({ where: { entityId: refundId } })).toBe(
      2,
    );
  });

  it('rolls back Bank refund request, approval and completion if their audit write fails', async () => {
    const { app, prisma } = context();
    const { bankRefund, approve, complete } = await operators();
    const receipt = await incoming();
    const key = randomUUID();
    const audit = vi.spyOn(app.get(AuditService), 'create');
    const rejectAudit = () =>
      audit.mockRejectedValueOnce(new Error('Synthetic refund audit failure'));

    rejectAudit();
    await bankRefund(receipt.id, '1000', key).expect(500);
    expect(await prisma.bankRefund.count()).toBe(0);
    expect(await prisma.auditLog.count()).toBe(0);
    const reserved = await bankRefund(receipt.id, '1000', key).expect(201);
    const refundId: string = reserved.body.id;
    const load = () =>
      prisma.bankRefund.findUniqueOrThrow({ where: { id: refundId } });

    rejectAudit();
    await approve(refundId, 'BANK_TRANSACTION').expect(500);
    expect(await load()).toMatchObject({
      status: 'PENDING',
      approvedAt: null,
      approvedByUserId: null,
    });
    await approve(refundId, 'BANK_TRANSACTION').expect(200);

    const proof = { transferReference: 'FIXTURE-RETRIED-TRANSFER' };
    rejectAudit();
    await complete(refundId, proof, 'BANK_TRANSACTION').expect(500);
    expect(await load()).toMatchObject({
      status: 'PENDING',
      succeededAt: null,
      executedByUserId: null,
      transferReference: null,
    });
    await complete(refundId, proof, 'BANK_TRANSACTION').expect(200);
    expect(await load()).toMatchObject({ status: 'SUCCEEDED', ...proof });
    expect(await prisma.auditLog.count({ where: { entityId: refundId } })).toBe(
      3,
    );
  });
});
