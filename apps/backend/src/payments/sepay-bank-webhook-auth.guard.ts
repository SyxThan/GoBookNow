import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { logger } from '../observability/logger.js';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;
const BANK_WEBHOOK_PATH = '/api/v1/webhooks/sepay/bank-transactions';

export function isSepayBankWebhookPath(path: string): boolean {
  return path.toLowerCase().replace(/\/$/, '') === BANK_WEBHOOK_PATH;
}

function validSignature(
  body: unknown,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!Buffer.isBuffer(body) || body.length === 0 || !timestamp || !signature) {
    return false;
  }

  const hex = /^sha256=([0-9a-fA-F]{64})$/.exec(signature)?.[1];
  if (
    !hex ||
    !/^[1-9][0-9]{0,10}$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) >
      MAX_TIMESTAMP_DRIFT_SECONDS
  ) {
    return false;
  }

  const expected = createHmac('sha256', secret)
    .update(timestamp)
    .update('.')
    .update(body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(hex, 'hex'));
}

@Injectable()
export class SepayBankWebhookAuthGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const secret = this.config.get<string>('SEPAY_BANK_WEBHOOK_SECRET');
    if (!secret?.trim()) {
      throw new ServiceUnavailableException('Bank webhook is unavailable.');
    }

    if (
      !validSignature(
        request.body,
        request.get('X-SePay-Timestamp'),
        request.get('X-SePay-Signature'),
        secret,
      )
    ) {
      logger.emit('warn', 'payment.bank_webhook.rejected');
      throw new UnauthorizedException(
        'Invalid SePay bank webhook credentials.',
      );
    }

    return true;
  }
}
