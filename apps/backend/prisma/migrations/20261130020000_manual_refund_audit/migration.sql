BEGIN;

ALTER TABLE "refunds"
    ADD COLUMN "approved_at" TIMESTAMPTZ(3),
    ADD COLUMN "approved_by_user_id" UUID,
    ADD COLUMN "executed_by_user_id" UUID,
    ADD COLUMN "transfer_reference" VARCHAR(128),
    ADD COLUMN "evidence_note" VARCHAR(500),
    ADD CONSTRAINT "refunds_approved_by_user_id_fkey"
        FOREIGN KEY ("approved_by_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "refunds_executed_by_user_id_fkey"
        FOREIGN KEY ("executed_by_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keep historical successful refunds as recorded. New writes must carry evidence.
ALTER TABLE "refunds"
    ADD CONSTRAINT "refunds_manual_transfer_evidence_check" CHECK (
        ("approved_at" IS NULL) = ("approved_by_user_id" IS NULL)
        AND (
            ("status" = 'SUCCEEDED' AND "approved_at" IS NOT NULL
                AND "succeeded_at" IS NOT NULL AND "succeeded_at" >= "approved_at"
                AND "executed_by_user_id" IS NOT NULL AND "transfer_reference" IS NOT NULL
                AND "transfer_reference" ~ '[^[:space:]]')
            OR ("status" <> 'SUCCEEDED' AND "succeeded_at" IS NULL
                AND "executed_by_user_id" IS NULL AND "transfer_reference" IS NULL AND "evidence_note" IS NULL)
        )
    ) NOT VALID;

CREATE INDEX "refunds_status_requested_at_idx" ON "refunds" ("status", "requested_at");

CREATE TABLE "bank_refunds" (
    "id" UUID NOT NULL,
    "bank_transaction_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "kind" "RefundKind" NOT NULL,
    "reason" "RefundReason" NOT NULL DEFAULT 'MANUAL_ADJUSTMENT',
    "reason_note" VARCHAR(500),
    "amount" BIGINT NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'VND',
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_at" TIMESTAMPTZ(3),
    "approved_by_user_id" UUID,
    "succeeded_at" TIMESTAMPTZ(3),
    "executed_by_user_id" UUID,
    "transfer_reference" VARCHAR(128),
    "evidence_note" VARCHAR(500),
    "cancelled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "bank_refunds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_refunds_bank_transaction_id_fkey"
        FOREIGN KEY ("bank_transaction_id") REFERENCES "payment_provider_transactions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bank_refunds_approved_by_user_id_fkey"
        FOREIGN KEY ("approved_by_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bank_refunds_executed_by_user_id_fkey"
        FOREIGN KEY ("executed_by_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bank_refunds_amount_check" CHECK ("amount" > 0 AND "currency" = 'VND'),
    CONSTRAINT "bank_refunds_manual_transfer_evidence_check" CHECK (
        ("approved_at" IS NULL) = ("approved_by_user_id" IS NULL)
        AND (
            ("status" = 'SUCCEEDED' AND "approved_at" IS NOT NULL
                AND "succeeded_at" IS NOT NULL AND "succeeded_at" >= "approved_at"
                AND "executed_by_user_id" IS NOT NULL AND "transfer_reference" IS NOT NULL
                AND "transfer_reference" ~ '[^[:space:]]')
            OR ("status" <> 'SUCCEEDED' AND "succeeded_at" IS NULL
                AND "executed_by_user_id" IS NULL AND "transfer_reference" IS NULL AND "evidence_note" IS NULL)
        )
    )
);

CREATE UNIQUE INDEX "bank_refunds_idempotency_key_key" ON "bank_refunds" ("idempotency_key");
CREATE INDEX "bank_refunds_bank_transaction_id_status_idx" ON "bank_refunds" ("bank_transaction_id", "status");
CREATE INDEX "bank_refunds_status_requested_at_idx" ON "bank_refunds" ("status", "requested_at");

COMMIT;
