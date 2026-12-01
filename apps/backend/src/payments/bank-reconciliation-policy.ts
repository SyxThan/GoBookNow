import { AuditAction, AuditEntityType } from '../audit/audit.constants.js';
import {
  BankTransactionStatus,
  type Prisma,
} from '../generated/prisma/client.js';

export function canManuallyMatchBankStatus(
  status: BankTransactionStatus,
): boolean {
  return (
    status === BankTransactionStatus.UNMATCHED ||
    status === BankTransactionStatus.AMOUNT_MISMATCH ||
    status === BankTransactionStatus.WRONG_ACCOUNT ||
    status === BankTransactionStatus.MANUAL_REVIEW
  );
}

export function canResolveBankStatus(
  status: BankTransactionStatus,
  conflictCount: number,
): boolean {
  return (
    status !== BankTransactionStatus.RECEIVED &&
    (status !== BankTransactionStatus.MATCHED || conflictCount > 0)
  );
}

export function isCurrentBankResolution(
  metadata: Prisma.JsonValue | undefined,
  conflictCount: number,
): boolean {
  return Boolean(
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    metadata.conflictCount === conflictCount,
  );
}

export function maskBankAccount(value: string | null): string | null {
  return value ? `••••${value.length > 4 ? value.slice(-4) : ''}` : null;
}

export function redactReconciliationReason(
  reason: string,
  accountNumber: string,
  subAccount: string | null,
): string {
  for (const value of [accountNumber, subAccount]) {
    if (!value) continue;
    const exact = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    reason = reason.replace(new RegExp(exact, 'giu'), () =>
      maskBankAccount(value)!,
    );
  }
  return reason;
}

export function latestBankResolution(
  client: Pick<Prisma.TransactionClient, 'auditLog'>,
  bankTransactionId: string,
) {
  return client.auditLog.findFirst({
    where: {
      entityType: AuditEntityType.BANK_TRANSACTION,
      // Older audit writers preserved the accepted UUID path casing.
      entityId: { equals: bankTransactionId, mode: 'insensitive' },
      action: AuditAction.BANK_TRANSACTION_RESOLVED,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true, metadata: true },
  });
}
