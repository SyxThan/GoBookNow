import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { RefundStatus } from '../generated/prisma/client.js';

const refundSources = ['PAYMENT', 'BANK_TRANSACTION'] as const;
export type RefundSource = (typeof refundSources)[number];

export class RefundSourceQuery {
  @IsOptional()
  @IsIn(refundSources)
  source: RefundSource = 'PAYMENT';
}

export class ListRefundsQuery extends RefundSourceQuery {
  @IsOptional()
  @IsEnum(RefundStatus)
  status?: RefundStatus;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}

export class CreateBankRefundDto {
  @IsString()
  @Matches(/^[1-9][0-9]{0,18}$/)
  amount: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reasonNote?: string;
}

export class CompleteRefundDto {
  @IsString()
  @MaxLength(128)
  transferReference: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  evidenceNote?: string;
}
