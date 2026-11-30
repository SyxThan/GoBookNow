import { ConfigService } from '@nestjs/config';
import { SepayBankQrProvider } from './sepay-bank-qr.provider.js';

const ACCOUNT_NUMBER = '0000000001';
const ACCOUNT_NAME = 'GoBookNow Test Fixture';

describe('SepayBankQrProvider', () => {
  it.each(['false', 'TRUE', ' true ', '1', '', true])(
    'keeps creation disabled for %s',
    (flag) => {
      const provider = new SepayBankQrProvider(
        new ConfigService({ SEPAY_BANK_QR_ENABLED: flag }),
      );

      expect(provider.isEnabled()).toBe(false);
    },
  );

  it('enables creation only for the literal true string', () => {
    const provider = new SepayBankQrProvider(
      new ConfigService({ SEPAY_BANK_QR_ENABLED: 'true' }),
    );

    expect(provider.isEnabled()).toBe(true);
  });

  it('captures the configured TPBank account without losing leading zeros', () => {
    const provider = new SepayBankQrProvider(
      new ConfigService({
        SEPAY_BANK_QR_ACCOUNT_NUMBER: ACCOUNT_NUMBER,
        SEPAY_BANK_QR_ACCOUNT_NAME: ` ${ACCOUNT_NAME} `,
      }),
    );

    expect(provider.getAccountSnapshot()).toEqual({
      bankCode: 'TPBank',
      bankAccountNumber: ACCOUNT_NUMBER,
      bankAccountName: ACCOUNT_NAME,
    });
  });

  it.each([
    ['', ACCOUNT_NAME],
    ['123ABC', ACCOUNT_NAME],
    [' 0001', ACCOUNT_NAME],
    ['1'.repeat(65), ACCOUNT_NAME],
    [ACCOUNT_NUMBER, ' '],
    [ACCOUNT_NUMBER, 'First line\nSecond line'],
    [ACCOUNT_NUMBER, 'a'.repeat(161)],
  ])(
    'rejects invalid account configuration before checkout',
    (number, name) => {
      const provider = new SepayBankQrProvider(
        new ConfigService({
          SEPAY_BANK_QR_ACCOUNT_NUMBER: number,
          SEPAY_BANK_QR_ACCOUNT_NAME: name,
        }),
      );

      expect(() => provider.getAccountSnapshot()).toThrow(
        'Bank QR checkout is unavailable.',
      );
    },
  );

  it('encodes an exact integer VND amount and reference in the VietQR URL', () => {
    const provider = new SepayBankQrProvider(new ConfigService());
    const reference = 'GBQ+ A&b';
    const url = new URL(
      provider.createQrUrl(ACCOUNT_NUMBER, 9_007_199_254_740_993n, reference),
    );

    expect(`${url.origin}${url.pathname}`).toBe('https://vietqr.app/img');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      acc: ACCOUNT_NUMBER,
      bank: 'TPBank',
      amount: '9007199254740993',
      des: reference,
    });
  });
});
