import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction, AuditEntityType } from '../audit/audit.constants.js';
import { PrismaService } from '../database/prisma/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { jobContext } from '../observability/context.js';
import { logger, safeErrorName } from '../observability/logger.js';
import { captureUnexpected } from '../observability/sentry.js';

export type BankMonitoringSnapshot = Readonly<{
  receivedCount: number;
  staleReceivedCount: number;
  oldestReceivedAgeSeconds: number;
  unresolvedExceptionCount: number;
  overdueExceptionCount: number;
  unresolvedConflictCount: number;
  latePaymentCount: number;
  amountMismatchCount: number;
  pendingRefundCount: number;
  approvedPendingRefundCount: number;
  overdueRefundCount: number;
  oldestPendingRefundAgeSeconds: number;
  durationMs: number;
}>;

type CountRow = {
  [Key in keyof Omit<BankMonitoringSnapshot, 'durationMs'>]: bigint;
};

function positiveSeconds(
  config: ConfigService,
  key: string,
  defaultValue: number,
  maximum: number,
): number {
  const raw = config.get<string>(key);
  const seconds = raw === undefined ? defaultValue : Number(raw);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > maximum) {
    throw new Error(`${key} must be an integer from 1 to ${maximum}`);
  }
  return seconds;
}

@Injectable()
export class SepayBankMonitorService {
  private readonly alertAfterSeconds: number;
  private readonly refundAlertAfterSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.alertAfterSeconds = positiveSeconds(
      config,
      'SEPAY_BANK_RECONCILIATION_ALERT_AFTER_SECONDS',
      300,
      604_800,
    );
    this.refundAlertAfterSeconds = positiveSeconds(
      config,
      'SEPAY_BANK_RECONCILIATION_REFUND_ALERT_AFTER_SECONDS',
      86_400,
      2_592_000,
    );
  }

  async collect(): Promise<BankMonitoringSnapshot> {
    const started = performance.now();
    // One statement provides one database snapshot and a single clock for
    // all ages. Never load ledger rows or refund details into the report.
    const [counts] = await this.prisma.$transaction(
      async (transaction) => {
        await transaction.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
        await transaction.$executeRaw(
          Prisma.sql`SET LOCAL statement_timeout = '5s'`,
        );
        return transaction.$queryRaw<CountRow[]>(Prisma.sql`
      WITH clock AS (
        SELECT statement_timestamp() AS db_now
      ),
      pending_receipts AS (
        SELECT
          count(*) AS "receivedCount",
          count(*) FILTER (WHERE ledger.received_at <=
            clock.db_now - make_interval(secs => ${this.alertAfterSeconds})) AS "staleReceivedCount",
          COALESCE(floor(max(EXTRACT(EPOCH FROM clock.db_now - ledger.received_at))), 0)::bigint
            AS "oldestReceivedAgeSeconds"
        FROM payment_provider_transactions ledger CROSS JOIN clock
        WHERE ledger.status = 'RECEIVED'
      ),
      conflict_counts AS (
        SELECT bank_transaction_id, count(*) AS delivery_count
        FROM payment_provider_transaction_conflicts
        GROUP BY bank_transaction_id
      ),
      latest_resolution AS (
        SELECT DISTINCT ON (lower(entity_id))
          lower(entity_id) AS ledger_id, metadata
        FROM audit_logs
        WHERE entity_type = ${AuditEntityType.BANK_TRANSACTION}
          AND action = ${AuditAction.BANK_TRANSACTION_RESOLVED}
        ORDER BY lower(entity_id), created_at DESC, id DESC
      ),
      unresolved_cases AS (
        SELECT ledger.status, ledger.received_at, COALESCE(conflicts.delivery_count, 0) AS delivery_count
        FROM payment_provider_transactions ledger
        LEFT JOIN conflict_counts conflicts ON conflicts.bank_transaction_id = ledger.id
        LEFT JOIN latest_resolution resolution ON resolution.ledger_id = ledger.id::text
        WHERE (ledger.status NOT IN ('RECEIVED', 'MATCHED') OR conflicts.delivery_count > 0)
          AND resolution.metadata->'conflictCount'
            IS DISTINCT FROM to_jsonb(COALESCE(conflicts.delivery_count, 0))
      ),
      case_counts AS (
        SELECT
          count(*) AS "unresolvedExceptionCount",
          count(*) FILTER (WHERE received_at <=
            clock.db_now - make_interval(secs => ${this.alertAfterSeconds})) AS "overdueExceptionCount",
          count(*) FILTER (WHERE delivery_count > 0) AS "unresolvedConflictCount",
          count(*) FILTER (WHERE status = 'LATE_PAYMENT') AS "latePaymentCount",
          count(*) FILTER (WHERE status = 'AMOUNT_MISMATCH') AS "amountMismatchCount"
        FROM unresolved_cases CROSS JOIN clock
      ),
      pending_refunds AS (
        SELECT requested_at, approved_at FROM refunds WHERE status = 'PENDING'
        UNION ALL
        SELECT requested_at, approved_at FROM bank_refunds WHERE status = 'PENDING'
      ),
      refund_counts AS (
        SELECT
          count(*) AS "pendingRefundCount",
          count(*) FILTER (WHERE approved_at IS NOT NULL) AS "approvedPendingRefundCount",
          count(*) FILTER (WHERE requested_at <=
            clock.db_now - make_interval(secs => ${this.refundAlertAfterSeconds})) AS "overdueRefundCount",
          COALESCE(floor(max(EXTRACT(EPOCH FROM clock.db_now - requested_at))), 0)::bigint
            AS "oldestPendingRefundAgeSeconds"
        FROM pending_refunds CROSS JOIN clock
      )
      SELECT * FROM pending_receipts CROSS JOIN case_counts CROSS JOIN refund_counts
      `);
      },
      { maxWait: 2_000, timeout: 10_000 },
    );
    if (!counts) throw new Error('Bank monitoring count query returned no row');

    return {
      receivedCount: Number(counts.receivedCount),
      staleReceivedCount: Number(counts.staleReceivedCount),
      oldestReceivedAgeSeconds: Math.max(
        0,
        Number(counts.oldestReceivedAgeSeconds),
      ),
      unresolvedExceptionCount: Number(counts.unresolvedExceptionCount),
      overdueExceptionCount: Number(counts.overdueExceptionCount),
      unresolvedConflictCount: Number(counts.unresolvedConflictCount),
      latePaymentCount: Number(counts.latePaymentCount),
      amountMismatchCount: Number(counts.amountMismatchCount),
      pendingRefundCount: Number(counts.pendingRefundCount),
      approvedPendingRefundCount: Number(counts.approvedPendingRefundCount),
      overdueRefundCount: Number(counts.overdueRefundCount),
      oldestPendingRefundAgeSeconds: Math.max(
        0,
        Number(counts.oldestPendingRefundAgeSeconds),
      ),
      durationMs: Math.round(performance.now() - started),
    };
  }

  report(): Promise<BankMonitoringSnapshot> {
    return jobContext('payment.bank_monitoring', async () => {
      try {
        const snapshot = await this.collect();
        logger.emit('info', 'payment.bank_monitoring.heartbeat', snapshot);
        if (
          snapshot.staleReceivedCount > 0 ||
          snapshot.overdueExceptionCount > 0 ||
          snapshot.unresolvedConflictCount > 0 ||
          snapshot.overdueRefundCount > 0
        ) {
          logger.emit('warn', 'payment.bank_monitoring.alert', {
            ...snapshot,
            reason: 'BANK_RECONCILIATION_REQUIRED',
          });
        }
        return snapshot;
      } catch (error: unknown) {
        logger.emit('error', 'payment.bank_monitoring.failed', {
          errorCode: safeErrorName(error),
        });
        captureUnexpected(error);
        throw error;
      }
    });
  }
}
