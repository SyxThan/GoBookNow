import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditAction, AuditEntityType } from '../audit/audit.constants.js';
import { AuditService } from '../audit/audit.service.js';
import { PrismaService } from '../database/prisma/prisma.service.js';
import {
  BankTransactionDirection,
  Prisma,
  RefundStatus,
} from '../generated/prisma/client.js';
import {
  canManuallyMatchBankStatus,
  canResolveBankStatus,
  isCurrentBankResolution,
  latestBankResolution,
  maskBankAccount,
  redactReconciliationReason,
} from '../payments/bank-reconciliation-policy.js';
import {
  lockBankTransaction,
  SepayBankPaymentService,
  validateBankMoney,
} from '../payments/sepay-bank-payment.service.js';
import type {
  AdminBankTransactionsQueryDto,
  MatchAdminBankTransactionDto,
} from './dto/admin-bank-transactions.dto.js';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BANK_CODE = /^[A-Z0-9]{1,64}$/;
const BANK_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/;

const listSelect = {
  id: true,
  provider: true,
  providerTransactionId: true,
  direction: true,
  bankCode: true,
  accountNumber: true,
  subAccount: true,
  amount: true,
  currency: true,
  bankReference: true,
  paymentCode: true,
  status: true,
  matchingReason: true,
  matchedAttemptId: true,
  appliedPaymentId: true,
  transactedAt: true,
  receivedAt: true,
  processedAt: true,
  _count: { select: { conflicts: true } },
} as const satisfies Prisma.PaymentProviderTransactionSelect;

const detailSelect = {
  ...listSelect,
  deliveryFingerprint: true,
  transferContent: true,
  conflicts: {
    orderBy: [{ receivedAt: 'desc' }, { deliveryFingerprint: 'desc' }],
    take: 20,
    select: { receivedAt: true, facts: true },
  },
  bankRefunds: {
    orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      status: true,
      amount: true,
      currency: true,
      approvedAt: true,
    },
  },
} as const satisfies Prisma.PaymentProviderTransactionSelect;

type LedgerListRow = Prisma.PaymentProviderTransactionGetPayload<{
  select: typeof listSelect;
}>;
type Resolution = { createdAt: Date; metadata: Prisma.JsonValue };

function missingLedger(): NotFoundException {
  return new NotFoundException({
    code: 'BANK_TRANSACTION_NOT_FOUND',
    message: 'Bank transaction not found.',
  });
}

function jsonRecord(value: Prisma.JsonValue): Prisma.JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

function displayReference(
  value: string | null,
  pattern: RegExp,
  row: LedgerListRow,
): string | null {
  if (
    !value ||
    !pattern.test(value) ||
    redactReconciliationReason(value, row.accountNumber, row.subAccount) !==
      value
  )
    return null;
  return value;
}

function listItem(row: LedgerListRow, resolution?: Resolution | null) {
  return {
    id: row.id,
    provider: row.provider,
    providerTransactionId: redactReconciliationReason(
      row.providerTransactionId,
      row.accountNumber,
      row.subAccount,
    ),
    direction: row.direction,
    bankCode: row.bankCode,
    accountNumberMasked: maskBankAccount(row.accountNumber) ?? '••••',
    subAccountMasked: maskBankAccount(row.subAccount),
    amount: row.amount.toString(),
    currency: row.currency,
    bankReference: displayReference(row.bankReference, BANK_REFERENCE, row),
    paymentCode: displayReference(row.paymentCode, BANK_CODE, row),
    status: row.status,
    matchingReason: row.matchingReason,
    matchedAttemptId: row.matchedAttemptId,
    appliedPaymentId: row.appliedPaymentId,
    transactedAt: row.transactedAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    processedAt: row.processedAt?.toISOString() ?? null,
    conflictCount: row._count.conflicts,
    resolvedAt:
      resolution &&
      isCurrentBankResolution(resolution.metadata, row._count.conflicts)
        ? resolution.createdAt.toISOString()
        : null,
  };
}

function conflictFacts(facts: Prisma.JsonValue) {
  const value = jsonRecord(facts);
  const direction = value?.direction;
  const amount = value?.amount;
  return {
    direction:
      direction === BankTransactionDirection.IN ||
      direction === BankTransactionDirection.OUT
        ? direction
        : null,
    amount:
      typeof amount === 'string' && /^[1-9][0-9]{0,18}$/.test(amount)
        ? amount
        : null,
    currency: value?.currency === 'VND' ? 'VND' : null,
  };
}

@Injectable()
export class AdminBankTransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly bankPayments: SepayBankPaymentService,
  ) {}

  async list(query: AdminBankTransactionsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.PaymentProviderTransactionWhereInput = {
      status: query.status,
    };
    if (query.search) {
      const search = query.search;
      where.OR = [
        ...(UUID_V4.test(search)
          ? [
              { id: search },
              { appliedPaymentId: search },
              { matchedAttemptId: search },
            ]
          : []),
        { providerTransactionId: { contains: search, mode: 'insensitive' } },
        { paymentCode: { contains: search, mode: 'insensitive' } },
        { bankReference: { contains: search, mode: 'insensitive' } },
      ];
    }
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.paymentProviderTransaction.count({ where }),
      this.prisma.paymentProviderTransaction.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        select: listSelect,
      }),
    ]);
    const resolutions = new Map<string, Resolution>();
    if (rows.length > 0) {
      const records = await this.prisma.auditLog.findMany({
        where: {
          entityType: AuditEntityType.BANK_TRANSACTION,
          entityId: { in: rows.map(({ id }) => id), mode: 'insensitive' },
          action: AuditAction.BANK_TRANSACTION_RESOLVED,
        },
        distinct: ['entityId'],
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { entityId: true, metadata: true, createdAt: true },
      });
      for (const record of records) {
        const canonicalId = record.entityId.toLowerCase();
        if (!resolutions.has(canonicalId)) resolutions.set(canonicalId, record);
      }
    }
    return {
      data: rows.map((row) => listItem(row, resolutions.get(row.id))),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async detail(id: string) {
    const row = await this.prisma.paymentProviderTransaction.findUnique({
      where: { id },
      select: detailSelect,
    });
    if (!row) throw missingLedger();
    const [events, resolution] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          entityType: AuditEntityType.BANK_TRANSACTION,
          entityId: { equals: row.id, mode: 'insensitive' },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
        select: {
          id: true,
          action: true,
          actorUserId: true,
          metadata: true,
          createdAt: true,
        },
      }),
      latestBankResolution(this.prisma, row.id),
    ]);
    const item = listItem(row, resolution);
    const activeRefund = row.bankRefunds.some(
      ({ status }) =>
        status === RefundStatus.PENDING || status === RefundStatus.SUCCEEDED,
    );
    return {
      ...item,
      transferReferences: (row.transferContent?.split(' ') ?? []).filter(
        (token) => displayReference(token, /^GBQ[A-F0-9]{20}$/, row) !== null,
      ),
      conflicts: row.conflicts.map(({ receivedAt, facts }) => ({
        receivedAt: receivedAt.toISOString(),
        ...conflictFacts(facts),
      })),
      audit: events.map(
        ({ id: eventId, action, actorUserId, metadata, createdAt }) => {
          const reason = jsonRecord(metadata)?.reason;
          return {
            id: eventId,
            action,
            actorUserId,
            reason:
              typeof reason === 'string'
                ? redactReconciliationReason(
                    reason,
                    row.accountNumber,
                    row.subAccount,
                  )
                : null,
            createdAt: createdAt.toISOString(),
          };
        },
      ),
      refunds: row.bankRefunds.map(({ amount, approvedAt, ...refund }) => ({
        ...refund,
        amount: amount.toString(),
        approvedAt: approvedAt?.toISOString() ?? null,
      })),
      canMatch:
        !item.resolvedAt &&
        !activeRefund &&
        row._count.conflicts === 0 &&
        canManuallyMatchBankStatus(row.status) &&
        !validateBankMoney(row),
      canResolve:
        !item.resolvedAt &&
        canResolveBankStatus(row.status, row._count.conflicts),
    };
  }

  async match(
    id: string,
    actorUserId: string,
    input: MatchAdminBankTransactionDto,
  ) {
    await this.bankPayments.applyManually(
      id,
      input.attemptId,
      actorUserId,
      input.reason,
    );
    return this.detail(id);
  }

  async resolve(id: string, actorUserId: string, reason: string) {
    await this.prisma.$transaction(
      async (transaction) => {
        await lockBankTransaction(transaction, id);
        const ledger = await transaction.paymentProviderTransaction.findUnique({
          where: { id },
          select: {
            id: true,
            status: true,
            accountNumber: true,
            subAccount: true,
            _count: { select: { conflicts: true } },
          },
        });
        if (!ledger) throw missingLedger();
        const conflictCount = ledger._count.conflicts;
        if (!canResolveBankStatus(ledger.status, conflictCount)) {
          throw new ConflictException({
            code: 'BANK_TRANSACTION_NOT_REVIEWABLE',
            message:
              'Bank transaction does not require a discrepancy disposition.',
          });
        }
        const existing = await latestBankResolution(transaction, ledger.id);
        if (isCurrentBankResolution(existing?.metadata, conflictCount)) return;
        await this.audit.create(
          {
            actorUserId,
            action: AuditAction.BANK_TRANSACTION_RESOLVED,
            entityType: AuditEntityType.BANK_TRANSACTION,
            entityId: ledger.id,
            metadata: {
              reason: redactReconciliationReason(
                reason,
                ledger.accountNumber,
                ledger.subAccount,
              ),
              status: ledger.status,
              conflictCount,
            },
          },
          transaction,
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    return this.detail(id);
  }
}
