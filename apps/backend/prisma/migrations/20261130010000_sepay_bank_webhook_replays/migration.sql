BEGIN;

ALTER TABLE "payment_provider_transactions"
    ADD COLUMN "delivery_fingerprint" VARCHAR(64),
    ADD CONSTRAINT "payment_provider_transactions_delivery_fingerprint_check" CHECK (
        "delivery_fingerprint" IS NULL OR "delivery_fingerprint" ~ '^[0-9a-f]{64}$'
    );

CREATE TABLE "payment_provider_transaction_conflicts" (
    "bank_transaction_id" UUID NOT NULL,
    "delivery_fingerprint" VARCHAR(64) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "facts" JSONB NOT NULL,

    CONSTRAINT "payment_provider_transaction_conflicts_pkey"
        PRIMARY KEY ("bank_transaction_id", "delivery_fingerprint"),
    CONSTRAINT "payment_provider_transaction_conflicts_fingerprint_check"
        CHECK ("delivery_fingerprint" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "payment_provider_transaction_conflicts_bank_transaction_id_fkey"
        FOREIGN KEY ("bank_transaction_id") REFERENCES "payment_provider_transactions" ("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

COMMIT;
