import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { BankTransactionDirection } from '../generated/prisma/client.js';
import { SEPAY_BANK_QR_BANK_CODE } from './providers/sepay/sepay-bank-qr.provider.js';

const MAX_DATABASE_AMOUNT = 9_223_372_036_854_775_807n;
const VIETNAM_OFFSET_MS = 7 * 60 * 60 * 1000;
const TPBANK_ALIASES = new Set([
  SEPAY_BANK_QR_BANK_CODE.toUpperCase(),
  'TPB',
  '970423',
  'NGÂN HÀNG TMCP TIÊN PHONG',
]);
const PAYMENT_REFERENCE =
  /(?<![\p{L}\p{N}_])GBQ[A-F0-9]{20}(?![\p{L}\p{N}_])/giu;
const MAX_TRANSFER_CONTENT_LENGTH = 1000;
const decoder = new TextDecoder('utf-8', { fatal: true });

export type SepayBankTransaction = Readonly<{
  providerTransactionId: string;
  direction: BankTransactionDirection;
  bankCode: string;
  accountNumber: string;
  subAccount: string | null;
  amount: bigint;
  bankReference: string | null;
  paymentCode: string | null;
  transferContent: string | null;
  transactedAt: Date;
  deliveryFingerprint: string;
}>;

function invalidPayload(): BadRequestException {
  return new BadRequestException({
    code: 'INVALID_BANK_TRANSACTION',
    message: 'Invalid SePay bank transaction payload.',
  });
}

function parseBody(rawBody: Buffer): Record<string, unknown> {
  let payload: unknown;
  try {
    payload = JSON.parse(
      decoder.decode(rawBody),
      (key: string, value: unknown, context?: { source?: string }) => {
        if (key === 'id' || key === 'transferAmount') {
          // Node 22 exposes the original number literal, before any JS rounding.
          return typeof value === 'number' ? context?.source : null;
        }
        return value;
      },
    );
  } catch {
    throw invalidPayload();
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidPayload();
  }
  return payload as Record<string, unknown>;
}

function readDecimal(value: unknown, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    !/^[1-9][0-9]*$/.test(value)
  ) {
    throw invalidPayload();
  }
  return value;
}

function readOptionalText(value: unknown, maxLength: number): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw invalidPayload();
  const normalized = value.trim();
  if (normalized.length > maxLength || /[\p{Cc}\p{Cs}]/u.test(normalized)) {
    throw invalidPayload();
  }
  return normalized || null;
}

function readVietnamTime(value: unknown): Date {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ||
    value.startsWith('0000-')
  ) {
    throw invalidPayload();
  }
  const date = new Date(`${value.replace(' ', 'T')}+07:00`);
  if (
    !Number.isFinite(date.getTime()) ||
    new Date(date.getTime() + VIETNAM_OFFSET_MS)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ') !== value
  ) {
    throw invalidPayload();
  }
  return date;
}

function readTransferContent(content: string): string | null {
  const references = new Set<string>();
  let length = 0;
  for (const [match] of content.matchAll(PAYMENT_REFERENCE)) {
    const reference = match.toUpperCase();
    if (references.has(reference)) continue;
    length += reference.length + Number(references.size > 0);
    if (length > MAX_TRANSFER_CONTENT_LENGTH) break;
    references.add(reference);
  }
  return references.size > 0 ? [...references].join(' ') : null;
}

export function normalizeSepayBankTransaction(
  rawBody: Buffer,
): SepayBankTransaction {
  const payload = parseBody(rawBody);
  const providerTransactionId = readDecimal(payload.id, 128);
  const amount = BigInt(readDecimal(payload.transferAmount, 19));
  if (amount > MAX_DATABASE_AMOUNT) throw invalidPayload();

  const gateway = readOptionalText(payload.gateway, 32);
  const accountNumber = readOptionalText(payload.accountNumber, 64);
  if (!gateway || !accountNumber || !/^[0-9]+$/.test(accountNumber)) {
    throw invalidPayload();
  }
  const bankCode = TPBANK_ALIASES.has(gateway.toUpperCase())
    ? SEPAY_BANK_QR_BANK_CODE
    : gateway;
  const subAccount = readOptionalText(payload.subAccount, 64);

  if (payload.transferType !== 'in' && payload.transferType !== 'out') {
    throw invalidPayload();
  }
  const direction =
    payload.transferType === 'in'
      ? BankTransactionDirection.IN
      : BankTransactionDirection.OUT;
  const transactedAt = readVietnamTime(payload.transactionDate);
  const bankReference = readOptionalText(payload.referenceCode, 128);
  const code = readOptionalText(payload.code, 64);
  if (code && !/^[A-Za-z0-9]+$/.test(code)) throw invalidPayload();
  const paymentCode = code?.toUpperCase() ?? null;
  if (typeof payload.content !== 'string' || /\p{Cs}/u.test(payload.content)) {
    throw invalidPayload();
  }
  const transferContent = readTransferContent(payload.content);
  const contentDigest = createHash('sha256')
    .update(payload.content)
    .digest('hex');
  const deliveryFingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        providerTransactionId,
        direction,
        bankCode,
        accountNumber,
        subAccount,
        amount.toString(),
        bankReference,
        paymentCode,
        transactedAt.toISOString(),
        contentDigest,
      ]),
    )
    .digest('hex');

  return {
    providerTransactionId,
    direction,
    bankCode,
    accountNumber,
    subAccount,
    amount,
    bankReference,
    paymentCode,
    transferContent,
    transactedAt,
    deliveryFingerprint,
  };
}
