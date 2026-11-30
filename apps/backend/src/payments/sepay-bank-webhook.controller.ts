import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import { normalizeSepayBankTransaction } from './sepay-bank-transaction.normalizer.js';
import { SepayBankWebhookAuthGuard } from './sepay-bank-webhook-auth.guard.js';
import { SepayBankWebhookService } from './sepay-bank-webhook.service.js';

@ApiTags('Payments')
@Controller('webhooks/sepay')
export class SepayBankWebhookController {
  constructor(private readonly bankWebhook: SepayBankWebhookService) {}

  @Post('bank-transactions')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(SepayBankWebhookAuthGuard)
  @ApiOperation({ summary: 'Receive a SePay Bank Transaction Webhook' })
  @ApiHeader({ name: 'X-SePay-Timestamp', required: true })
  @ApiHeader({ name: 'X-SePay-Signature', required: true })
  @ApiCreatedResponse({
    description: 'The authenticated bank transaction was recorded.',
    schema: { example: { success: true } },
  })
  @ApiBadRequestResponse({ description: 'Invalid bank transaction payload.' })
  @ApiUnauthorizedResponse({
    description: 'Invalid or missing bank signature.',
  })
  @ApiUnsupportedMediaTypeResponse({
    description: 'Uncompressed JSON is required.',
  })
  @ApiServiceUnavailableResponse({ description: 'Webhook is unavailable.' })
  async receive(@Body() rawBody: Buffer): Promise<Readonly<{ success: true }>> {
    await this.bankWebhook.ingest(normalizeSepayBankTransaction(rawBody));
    return { success: true };
  }
}
