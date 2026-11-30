import { BadRequestException } from '@nestjs/common';
import { BankTransactionDirection } from '../generated/prisma/client.js';
import { normalizeSepayBankTransaction } from './sepay-bank-transaction.normalizer.js';

const REFERENCE = 'GBQ0123456789ABCDEF0123';
const OTHER_REFERENCE = 'GBQABCDEF0123456789ABCD';

function body(
  overrides: Record<string, unknown> = {},
  id = '92704',
  amount = '250000',
): Buffer {
  return Buffer.from(
    JSON.stringify({
      id: null,
      gateway: 'TPBank',
      transactionDate: '2026-11-30 11:08:33',
      accountNumber: '0000000001',
      subAccount: '',
      code: REFERENCE,
      content: REFERENCE,
      transferType: 'in',
      transferAmount: null,
      referenceCode: 'FT00123',
      ...overrides,
    })
      .replace('"id":null', `"id":${id}`)
      .replace('"transferAmount":null', `"transferAmount":${amount}`),
  );
}

describe('normalizeSepayBankTransaction', () => {
  it('retains exact numeric literals and filters unneeded fields and transfer text', () => {
    const event = normalizeSepayBankTransaction(
      body(
        {
          gateway: 'TPB',
          content: `Example sender, ${REFERENCE}, X${OTHER_REFERENCE}; ${OTHER_REFERENCE.toLowerCase()} ${REFERENCE}`,
          description: 'Sender description that should be discarded',
          accumulated: 50_000,
          metadata: { extra: true },
        },
        '9007199254740993',
        '9223372036854775807',
      ),
    );

    expect(event).toEqual({
      providerTransactionId: '9007199254740993',
      direction: BankTransactionDirection.IN,
      bankCode: 'TPBank',
      accountNumber: '0000000001',
      subAccount: null,
      amount: 9_223_372_036_854_775_807n,
      bankReference: 'FT00123',
      paymentCode: REFERENCE,
      transferContent: `${REFERENCE} ${OTHER_REFERENCE}`,
      transactedAt: new Date('2026-11-30T04:08:33.000Z'),
      deliveryFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it.each(['TPBank', 'TPB', '970423', 'Ngân hàng TMCP Tiên Phong'])(
    'recognizes the official TPBank identifier %s',
    (gateway) => {
      expect(normalizeSepayBankTransaction(body({ gateway })).bankCode).toBe(
        'TPBank',
      );
    },
  );

  it('retains a different bank and outbound direction without a payment code', () => {
    const event = normalizeSepayBankTransaction(
      body({
        gateway: 'ACB',
        code: undefined,
        subAccount: null,
        referenceCode: null,
        content: `X${REFERENCE} ${REFERENCE}0 _${REFERENCE} ${REFERENCE.replace('B', 'В')}`,
        transferType: 'out',
      }),
    );

    expect(event).toMatchObject({
      bankCode: 'ACB',
      direction: BankTransactionDirection.OUT,
      subAccount: null,
      paymentCode: null,
      bankReference: null,
      transferContent: null,
    });
  });

  it('preserves a conflicting payment code separately from the transfer token', () => {
    const event = normalizeSepayBankTransaction(
      body({ code: 'dh123456', content: REFERENCE }),
    );

    expect(event.paymentCode).toBe('DH123456');
    expect(event.transferContent).toBe(REFERENCE);
  });

  it('fingerprints canonical money facts and changes to the original memo', () => {
    const base = normalizeSepayBankTransaction(body());
    const replay = normalizeSepayBankTransaction(
      body({ gateway: 'TPB', description: 'updated', accumulated: 800_000 }),
    );
    const changedMemo = normalizeSepayBankTransaction(
      body({ content: `Changed text ${REFERENCE}` }),
    );
    const changedAmount = normalizeSepayBankTransaction(body({}, '92704', '1'));

    expect(replay.deliveryFingerprint).toBe(base.deliveryFingerprint);
    expect(changedMemo.transferContent).toBe(base.transferContent);
    expect(changedMemo.deliveryFingerprint).not.toBe(base.deliveryFingerprint);
    expect(changedAmount.deliveryFingerprint).not.toBe(
      base.deliveryFingerprint,
    );
  });

  it.each(['0', '-1', '1e4', '1.0', '"123"', '9'.repeat(129)])(
    'rejects a noncanonical or unsupported provider ID %s',
    (id) => {
      expect(() => normalizeSepayBankTransaction(body({}, id))).toThrow(
        BadRequestException,
      );
    },
  );

  it.each(['0', '-1', '1e4', '1.0', '"123"', '9223372036854775808'])(
    'rejects a noncanonical or out-of-range VND amount %s',
    (amount) => {
      expect(() =>
        normalizeSepayBankTransaction(body({}, '1', amount)),
      ).toThrow(BadRequestException);
    },
  );

  it.each([
    { transactionDate: '2026-02-29 00:00:00' },
    { transactionDate: '2026-11-30 24:00:00' },
    { transactionDate: '2026-11-30T00:00:00Z' },
    { accountNumber: 123 },
    { accountNumber: '12A' },
    { gateway: '' },
    { gateway: 'X'.repeat(33) },
    { transferType: 'credit' },
    { subAccount: 3 },
    { content: null },
    { code: 'word with punctuation!' },
    { code: 'ß'.repeat(64) },
    { content: 'Escaped lone surrogate \uD800' },
    { referenceCode: 'FT\uDFFF' },
  ])('rejects mismatched payload fields %j', (fields) => {
    expect(() => normalizeSepayBankTransaction(body(fields))).toThrow(
      BadRequestException,
    );
  });

  it.each([Buffer.from('['), Buffer.from('[]'), Buffer.from([0xc3, 0x28])])(
    'rejects malformed or non-object JSON without exposing the input',
    (rawBody) => {
      expect(() => normalizeSepayBankTransaction(rawBody)).toThrow(
        'Invalid SePay bank transaction payload.',
      );
    },
  );
});
