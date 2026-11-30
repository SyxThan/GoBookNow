import { ApiProperty } from '@nestjs/swagger';
import { PaymentAttemptMethod } from '../../generated/prisma/client.js';

class SepayBankQrAccountDto {
  @ApiProperty({ example: 'TPBank' })
  bankCode: string;

  @ApiProperty({
    description: 'Receiving account number, including leading zeros.',
  })
  accountNumber: string;

  @ApiProperty()
  accountName: string;
}

export class SepayBankQrResponseDto {
  @ApiProperty({ format: 'uuid' })
  paymentId: string;

  @ApiProperty({ format: 'uuid' })
  attemptId: string;

  @ApiProperty({ enum: [PaymentAttemptMethod.BANK_QR] })
  method: typeof PaymentAttemptMethod.BANK_QR;

  @ApiProperty({ example: '300000', description: 'Integer money string.' })
  amount: string;

  @ApiProperty({ enum: ['VND'] })
  currency: 'VND';

  @ApiProperty({ type: SepayBankQrAccountDto })
  bankAccount: SepayBankQrAccountDto;

  @ApiProperty()
  transferContent: string;

  @ApiProperty({ format: 'uri' })
  qrUrl: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;

  @ApiProperty({ format: 'date-time' })
  serverTime: string;
}
