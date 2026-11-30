import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { BankTransactionStatus } from '../../generated/prisma/client.js';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class AdminBankTransactionsQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1_000_000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page?: number;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ enum: BankTransactionStatus })
  @IsOptional()
  @IsEnum(BankTransactionStatus)
  status?: BankTransactionStatus;

  @ApiPropertyOptional({
    maxLength: 128,
    description:
      'Ledger, Payment or Attempt ID, payment code, bank reference or SePay transaction ID',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(128)
  search?: string;
}

export class ResolveAdminBankTransactionDto {
  @ApiProperty({ minLength: 1, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  @Matches(/^[^\p{Cc}\p{Cs}]+$/u)
  reason: string;
}

export class MatchAdminBankTransactionDto extends ResolveAdminBankTransactionDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  attemptId: string;
}
