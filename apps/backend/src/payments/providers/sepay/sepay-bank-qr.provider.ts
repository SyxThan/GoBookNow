import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const SEPAY_BANK_QR_BANK_CODE = 'TPBank';

@Injectable()
export class SepayBankQrProvider {
  constructor(private readonly config: ConfigService) {}

  isEnabled(): boolean {
    return this.config.get<string>('SEPAY_BANK_QR_ENABLED') === 'true';
  }

  getAccountSnapshot() {
    const bankAccountNumber = this.config.get<string>(
      'SEPAY_BANK_QR_ACCOUNT_NUMBER',
    );
    const accountName = this.config.get<string>('SEPAY_BANK_QR_ACCOUNT_NAME');
    const bankAccountName = accountName?.trim();

    if (
      !bankAccountNumber ||
      !/^[0-9]{1,64}$/.test(bankAccountNumber) ||
      !bankAccountName ||
      bankAccountName.length > 160 ||
      /\p{Cc}/u.test(bankAccountName)
    ) {
      throw new ServiceUnavailableException({
        code: 'BANK_QR_CONFIGURATION_INVALID',
        message: 'Bank QR checkout is unavailable.',
      });
    }

    return {
      bankCode: SEPAY_BANK_QR_BANK_CODE,
      bankAccountNumber,
      bankAccountName,
    };
  }

  createQrUrl(
    accountNumber: string,
    amount: bigint,
    reference: string,
  ): string {
    const url = new URL('https://vietqr.app/img');
    url.search = new URLSearchParams({
      acc: accountNumber,
      bank: SEPAY_BANK_QR_BANK_CODE,
      amount: amount.toString(),
      des: reference,
    }).toString();
    return url.toString();
  }
}
