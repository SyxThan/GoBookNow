BEGIN;

CREATE TYPE "PaymentAttemptMethod" AS ENUM ('HOSTED_CHECKOUT', 'BANK_QR');
CREATE TYPE "BankTransactionDirection" AS ENUM ('IN', 'OUT');
CREATE TYPE "BankTransactionStatus" AS ENUM (
    'RECEIVED',
    'MATCHED',
    'UNMATCHED',
    'AMOUNT_MISMATCH',
    'WRONG_DIRECTION',
    'WRONG_ACCOUNT',
    'LATE_PAYMENT',
    'MANUAL_REVIEW'
);

ALTER TABLE "payment_attempts"
    ADD COLUMN "method" "PaymentAttemptMethod" NOT NULL DEFAULT 'HOSTED_CHECKOUT',
    ADD COLUMN "bank_code" VARCHAR(32),
    ADD COLUMN "bank_account_number" VARCHAR(64),
    ADD COLUMN "bank_account_name" VARCHAR(160),
    ADD CONSTRAINT "payment_attempts_bank_qr_snapshot_check" CHECK (
        "method" <> 'BANK_QR' OR (
            "bank_code" IS NOT NULL AND "bank_code" ~ '[^[:space:]]' AND
            "bank_account_number" IS NOT NULL AND "bank_account_number" ~ '[^[:space:]]' AND
            "bank_account_name" IS NOT NULL AND "bank_account_name" ~ '[^[:space:]]' AND
            "merchant_reference" ~ '[^[:space:]]' AND
            "expires_at" IS NOT NULL AND
            "amount" > 0 AND "currency" = 'VND' AND
            "provider_transaction_id" IS NULL
        )
    );

CREATE INDEX "payment_attempts_payment_method_status_expiry_idx"
    ON "payment_attempts" ("payment_id", "method", "status", "expires_at");

-- The composite foreign key below ties an application to the attempt's own Payment.
CREATE UNIQUE INDEX "payment_attempts_id_payment_id_key" ON "payment_attempts" ("id", "payment_id");

CREATE TABLE "payment_provider_transactions" (
    "id" UUID NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "provider_transaction_id" VARCHAR(128) NOT NULL,
    "direction" "BankTransactionDirection" NOT NULL,
    "bank_code" VARCHAR(32) NOT NULL,
    "account_number" VARCHAR(64) NOT NULL,
    "sub_account" VARCHAR(64),
    "amount" BIGINT NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'VND',
    "bank_reference" VARCHAR(128),
    "payment_code" VARCHAR(64),
    "transfer_content" VARCHAR(1000),
    "redacted_payload" JSONB,
    "transacted_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),
    "status" "BankTransactionStatus" NOT NULL DEFAULT 'RECEIVED',
    "matching_reason" VARCHAR(64),
    "matched_attempt_id" UUID,
    "applied_payment_id" UUID,

    CONSTRAINT "payment_provider_transactions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_provider_transactions_identity_check" CHECK (
        "provider_transaction_id" ~ '[^[:space:]]' AND
        "bank_code" ~ '[^[:space:]]' AND "account_number" ~ '[^[:space:]]'
    ),
    CONSTRAINT "payment_provider_transactions_amount_check" CHECK ("amount" > 0 AND "currency" = 'VND'),
    CONSTRAINT "payment_provider_transactions_application_check" CHECK (
        ("status" = 'MATCHED' AND "direction" = 'IN' AND
            "matched_attempt_id" IS NOT NULL AND "applied_payment_id" IS NOT NULL) OR
        ("status" <> 'MATCHED' AND "applied_payment_id" IS NULL)
    ),
    CONSTRAINT "payment_provider_transactions_matched_attempt_id_fkey"
        FOREIGN KEY ("matched_attempt_id") REFERENCES "payment_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "payment_provider_transactions_application_attempt_fkey"
        FOREIGN KEY ("matched_attempt_id", "applied_payment_id")
        REFERENCES "payment_attempts" ("id", "payment_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "payment_provider_transactions_applied_payment_id_fkey"
        FOREIGN KEY ("applied_payment_id") REFERENCES "payments" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "payment_provider_transactions_provider_id_key"
    ON "payment_provider_transactions" ("provider", "provider_transaction_id");
CREATE UNIQUE INDEX "payment_provider_transactions_applied_payment_id_key"
    ON "payment_provider_transactions" ("applied_payment_id");
CREATE INDEX "payment_provider_transactions_status_received_at_idx"
    ON "payment_provider_transactions" ("status", "received_at");
CREATE INDEX "payment_provider_transactions_account_time_idx"
    ON "payment_provider_transactions" ("bank_code", "account_number", "transacted_at");
CREATE INDEX "payment_provider_transactions_matched_attempt_id_idx"
    ON "payment_provider_transactions" ("matched_attempt_id");

COMMIT;
