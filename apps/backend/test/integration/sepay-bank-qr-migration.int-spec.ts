import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { assertIntegrationDatabase } from './helpers/test-environment.js';

const bankQrMigration = '20261130000000_sepay_bank_qr';
const refundAuditMigration = '20261130020000_manual_refund_audit';
const amount = '250000';
const expiresAt = new Date('2026-12-01T00:10:00.000Z');
const succeededAt = new Date('2026-12-01T00:03:00.000Z');
const providerTransactionId = '9007199254740993';

async function withScratchDatabase(check: (scratch: Client) => Promise<void>) {
  const base = assertIntegrationDatabase();
  const database = `gobook_test_upgrade_${randomUUID().replaceAll('-', '')}`;
  const target = new URL(base);
  target.pathname = `/${database}`;
  assertIntegrationDatabase({ ...process.env, DATABASE_URL: target.href });

  // Only a newly created, randomly named database is ever passed to DROP DATABASE.
  const control = new Client({
    connectionString: base.href,
    connectionTimeoutMillis: 5000,
  });
  await control.connect();
  try {
    await control.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    try {
      const scratch = new Client({
        connectionString: target.href,
        connectionTimeoutMillis: 5000,
      });
      await scratch.connect();
      try {
        const result = await scratch.query('SELECT current_database() AS name');
        expect(result.rows[0]?.name).toBe(database);
        await check(scratch);
      } finally {
        await scratch.end();
      }
    } finally {
      await control.query(`DROP DATABASE "${database}"`);
    }
  } finally {
    await control.end();
  }
}

function migrationSql(name: string) {
  return readFile(`prisma/migrations/${name}/migration.sql`, 'utf8');
}

async function seedLegacyPayments(db: Client) {
  const customer = randomUUID();
  const owner = randomUUID();
  const vendor = randomUUID();
  const paidBooking = randomUUID();
  const pendingBooking = randomUUID();
  const paidPayment = randomUUID();
  const pendingPayment = randomUUID();
  await db.query(
    `INSERT INTO users (id, email, updated_at)
     VALUES ($1, 'migration-customer@example.invalid', NOW()),
            ($2, 'migration-vendor@example.invalid', NOW())`,
    [customer, owner],
  );
  await db.query(
    `INSERT INTO vendors (id, owner_user_id, display_name, slug, updated_at)
     VALUES ($1, $2, 'Migration Vendor', 'migration-vendor', NOW())`,
    [vendor, owner],
  );
  await db.query(
    `INSERT INTO bookings (id, booking_code, customer_id, vendor_id, status,
                           subtotal_amount, total_amount, expires_at, confirmed_at, updated_at)
     VALUES ($1, 'MIGRATION-PAID', $3, $4, 'CONFIRMED', $5, $5, $6, $7, NOW()),
            ($2, 'MIGRATION-PENDING', $3, $4, 'PENDING_PAYMENT', $5, $5, $6, NULL, NOW())`,
    [
      paidBooking,
      pendingBooking,
      customer,
      vendor,
      amount,
      expiresAt,
      succeededAt,
    ],
  );
  await db.query(
    `INSERT INTO payments (id, booking_id, status, amount, succeeded_at, updated_at)
     VALUES ($1, $3, 'SUCCEEDED', $5, $6, NOW()), ($2, $4, 'PENDING', $5, NULL, NOW())`,
    [
      paidPayment,
      pendingPayment,
      paidBooking,
      pendingBooking,
      amount,
      succeededAt,
    ],
  );
  return { paidPayment, pendingPayment };
}

async function writeHostedAttempt(
  db: Client,
  paymentId: string,
  merchantReference: string,
  transactionId: string | null = null,
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO payment_attempts (id, payment_id, provider, status, amount, merchant_reference,
                                    provider_transaction_id, expires_at, succeeded_at, updated_at)
     VALUES ($1, $2, 'SEPAY', $3, $4, $5, $6, $7, $8, NOW())`,
    [
      id,
      paymentId,
      transactionId ? 'SUCCEEDED' : 'PENDING',
      amount,
      merchantReference,
      transactionId,
      expiresAt,
      transactionId ? succeededAt : null,
    ],
  );
  return id;
}

function writeBankAttempt(
  db: Client,
  paymentId: string,
  merchantReference: string,
  values: {
    amount?: string;
    accountNumber?: string | null;
    transactionId?: string;
  } = {},
) {
  const id = randomUUID();
  return db.query(
    `INSERT INTO payment_attempts (id, payment_id, provider, method, amount, merchant_reference,
                                    provider_transaction_id, expires_at, bank_code,
                                    bank_account_number, bank_account_name, updated_at)
     VALUES ($1, $2, 'SEPAY', 'BANK_QR', $3, $4, $5, $6, 'TPB', $7, 'Migration Vendor', NOW())
     RETURNING id, method, amount::text, bank_code, bank_account_number, bank_account_name`,
    [
      id,
      paymentId,
      values.amount ?? amount,
      merchantReference,
      values.transactionId ?? null,
      expiresAt,
      values.accountNumber === undefined ? '000001234' : values.accountNumber,
    ],
  );
}

function writeBankTransaction(
  db: Client,
  transactionId: string,
  values: { amount?: string; currency?: string; direction?: 'IN' | 'OUT' } = {},
) {
  return db.query(
    `INSERT INTO payment_provider_transactions (id, provider, provider_transaction_id, direction,
                                                bank_code, account_number, amount, currency, transacted_at)
     VALUES ($1, 'SEPAY', $2, $3, 'TPB', '000001234', $4, $5, $6)
     RETURNING id, provider_transaction_id, status`,
    [
      randomUUID(),
      transactionId,
      values.direction ?? 'IN',
      values.amount ?? amount,
      values.currency ?? 'VND',
      succeededAt,
    ],
  );
}

describe('SePay Bank QR populated schema upgrade', () => {
  it('preserves Hosted Checkout and enforces Bank QR constraints on the upgraded schema', async () => {
    await withScratchDatabase(async (db) => {
      const entries = await readdir('prisma/migrations', {
        withFileTypes: true,
      });
      const history = entries
        .filter((entry) => entry.isDirectory() && entry.name < bankQrMigration)
        .map((entry) => entry.name)
        .sort();
      for (const name of history) await db.query(await migrationSql(name));

      const { paidPayment, pendingPayment } = await seedLegacyPayments(db);
      const paidAttempt = await writeHostedAttempt(
        db,
        paidPayment,
        'GBKLEGACYPAID',
        providerTransactionId,
      );
      const pendingAttempt = await writeHostedAttempt(
        db,
        pendingPayment,
        'GBKLEGACYPENDING',
      );
      const oldRecords = await db.query(
        'SELECT * FROM payment_attempts ORDER BY merchant_reference',
      );
      const oldPayments = await db.query('SELECT * FROM payments ORDER BY id');
      const oldBookings = await db.query('SELECT * FROM bookings ORDER BY id');

      await db.query(await migrationSql(bankQrMigration));

      const records = await db.query(
        'SELECT * FROM payment_attempts ORDER BY merchant_reference',
      );
      expect(records.rows).toEqual(
        oldRecords.rows.map((row) => ({
          ...row,
          method: 'HOSTED_CHECKOUT',
          bank_code: null,
          bank_account_number: null,
          bank_account_name: null,
        })),
      );
      expect(records.rows.map((row) => row.id)).toEqual([
        paidAttempt,
        pendingAttempt,
      ]);
      expect(
        (await db.query('SELECT * FROM payments ORDER BY id')).rows,
      ).toEqual(oldPayments.rows);
      expect(
        (await db.query('SELECT * FROM bookings ORDER BY id')).rows,
      ).toEqual(oldBookings.rows);

      const newLegacyId = await writeHostedAttempt(
        db,
        pendingPayment,
        'GBKLEGACYAFTER',
      );
      const legacyWrite = await db.query(
        `UPDATE payment_attempts SET provider_transaction_id = 'migration-gateway-after'
         WHERE id = $1 RETURNING method, provider_transaction_id, bank_account_number`,
        [newLegacyId],
      );
      expect(legacyWrite.rows).toEqual([
        {
          method: 'HOSTED_CHECKOUT',
          provider_transaction_id: 'migration-gateway-after',
          bank_account_number: null,
        },
      ]);
      await expect(
        writeHostedAttempt(
          db,
          paidPayment,
          'GBKLEGACYDUPLICATE',
          providerTransactionId,
        ),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'payment_attempts_provider_provider_transaction_id_key',
      });

      const snapshotCheck = {
        code: '23514',
        constraint: 'payment_attempts_bank_qr_snapshot_check',
      };
      await expect(
        writeBankAttempt(db, pendingPayment, 'GBKQRZEROMIGRATION', {
          amount: '0',
        }),
      ).rejects.toMatchObject(snapshotCheck);
      await expect(
        writeBankAttempt(db, pendingPayment, 'GBKQRNOSNAPSHOT', {
          accountNumber: null,
        }),
      ).rejects.toMatchObject(snapshotCheck);
      await expect(
        writeBankAttempt(db, pendingPayment, 'GBKQRGATEWAYID', {
          transactionId: 'gateway-only',
        }),
      ).rejects.toMatchObject(snapshotCheck);
      const bankAttempt = (
        await writeBankAttempt(db, pendingPayment, 'GBKQRVALID')
      ).rows[0];
      expect(bankAttempt).toMatchObject({
        method: 'BANK_QR',
        amount,
        bank_code: 'TPB',
        bank_account_number: '000001234',
        bank_account_name: 'Migration Vendor',
      });

      const amountCheck = {
        code: '23514',
        constraint: 'payment_provider_transactions_amount_check',
      };
      await expect(
        writeBankTransaction(db, 'zero-amount', { amount: '0' }),
      ).rejects.toMatchObject(amountCheck);
      await expect(
        writeBankTransaction(db, 'foreign-currency', { currency: 'USD' }),
      ).rejects.toMatchObject(amountCheck);
      // The same opaque ID is valid once at each independent provider product boundary.
      const bankTransaction = (
        await writeBankTransaction(db, providerTransactionId)
      ).rows[0];
      expect(bankTransaction).toMatchObject({
        provider_transaction_id: providerTransactionId,
        status: 'RECEIVED',
      });
      await expect(
        writeBankTransaction(db, providerTransactionId),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'payment_provider_transactions_provider_id_key',
      });

      const applicationCheck = {
        code: '23514',
        constraint: 'payment_provider_transactions_application_check',
      };
      await expect(
        db.query(
          `UPDATE payment_provider_transactions SET status = 'MATCHED' WHERE id = $1`,
          [bankTransaction.id],
        ),
      ).rejects.toMatchObject(applicationCheck);
      const apply = `UPDATE payment_provider_transactions SET status = 'MATCHED',
                           matched_attempt_id = $2, applied_payment_id = $3 WHERE id = $1`;
      const outgoing = (
        await writeBankTransaction(db, 'outgoing-bank-transfer', {
          direction: 'OUT',
        })
      ).rows[0];
      await expect(
        db.query(apply, [outgoing.id, bankAttempt.id, pendingPayment]),
      ).rejects.toMatchObject(applicationCheck);
      await expect(
        db.query(apply, [bankTransaction.id, bankAttempt.id, paidPayment]),
      ).rejects.toMatchObject({
        code: '23503',
        constraint: 'payment_provider_transactions_application_attempt_fkey',
      });
      await db.query(apply, [
        bankTransaction.id,
        bankAttempt.id,
        pendingPayment,
      ]);
      const secondBankTransaction = (
        await writeBankTransaction(db, 'second-bank-transfer')
      ).rows[0];
      await expect(
        db.query(apply, [
          secondBankTransaction.id,
          bankAttempt.id,
          pendingPayment,
        ]),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'payment_provider_transactions_applied_payment_id_key',
      });
      const application = await db.query(
        `SELECT id, matched_attempt_id FROM payment_provider_transactions WHERE applied_payment_id = $1`,
        [pendingPayment],
      );
      expect(application.rows).toEqual([
        {
          id: bankTransaction.id,
          matched_attempt_id: bankAttempt.id,
        },
      ]);
    });
  });
});

describe('Manual refund populated schema upgrade', () => {
  it('preserves historical refunds and requires evidence for new success writes', async () => {
    await withScratchDatabase(async (db) => {
      const history = (
        await readdir('prisma/migrations', { withFileTypes: true })
      )
        .filter(
          (entry) => entry.isDirectory() && entry.name < refundAuditMigration,
        )
        .map((entry) => entry.name)
        .sort();
      for (const name of history) await db.query(await migrationSql(name));

      const { paidPayment } = await seedLegacyPayments(db);
      const actor = (
        await db.query<{ id: string }>(
          `SELECT customer_id AS id FROM bookings
         WHERE id = (SELECT booking_id FROM payments WHERE id = $1)`,
          [paidPayment],
        )
      ).rows[0]!.id;
      const legacy = randomUUID();
      const pending = randomUUID();
      await db.query(
        `INSERT INTO refunds (id, payment_id, idempotency_key, status, kind,
                              reason, amount, currency, succeeded_at, updated_at)
         VALUES ($1, $3, 'historical-success', 'SUCCEEDED', 'PARTIAL',
                 'MANUAL_ADJUSTMENT', 50000, 'VND', $4, NOW()),
                ($2, $3, 'historical-pending', 'PENDING', 'PARTIAL',
                 'MANUAL_ADJUSTMENT', 75000, 'VND', NULL, NOW())`,
        [legacy, pending, paidPayment, succeededAt],
      );
      const original = await db.query('SELECT * FROM refunds ORDER BY id');
      await db.query(await migrationSql(refundAuditMigration));

      expect(
        (await db.query('SELECT * FROM refunds ORDER BY id')).rows,
      ).toEqual(
        original.rows.map((row) => ({
          ...row,
          approved_at: null,
          approved_by_user_id: null,
          executed_by_user_id: null,
          transfer_reference: null,
          evidence_note: null,
        })),
      );
      const check = {
        code: '23514',
        constraint: 'refunds_manual_transfer_evidence_check',
      };
      await expect(
        db.query(
          `UPDATE refunds SET status = 'SUCCEEDED', succeeded_at = NOW() WHERE id = $1`,
          [pending],
        ),
      ).rejects.toMatchObject(check);
      await expect(
        db.query(
          `UPDATE refunds SET transfer_reference = 'replace-history' WHERE id = $1`,
          [legacy],
        ),
      ).rejects.toMatchObject(check);
      await db.query(
        `UPDATE refunds SET approved_at = $2, approved_by_user_id = $3 WHERE id = $1`,
        [pending, succeededAt, actor],
      );
      const recorded = await db.query(
        `UPDATE refunds SET status = 'SUCCEEDED', succeeded_at = $2,
          executed_by_user_id = $3, transfer_reference = 'fixture-proof'
         WHERE id = $1 RETURNING status, approved_at, succeeded_at, transfer_reference`,
        [pending, succeededAt, actor],
      );
      expect(recorded.rows).toEqual([
        {
          status: 'SUCCEEDED',
          approved_at: succeededAt,
          succeeded_at: succeededAt,
          transfer_reference: 'fixture-proof',
        },
      ]);
    });
  });
});
