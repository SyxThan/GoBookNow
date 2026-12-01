import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { RoleCode } from '../auth/constants/role.constants.js';
import { CurrentUserDecorator } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import type { CurrentUser } from '../auth/types/jwt-payload.type.js';
import { SWAGGER_ACCESS_TOKEN_SECURITY } from '../swagger.js';
import { CreateSepayPaymentDto } from './dto/create-sepay-payment.dto.js';
import { PaymentResultResponseDto } from './dto/payment-result-response.dto.js';
import { SepayBankQrResponseDto } from './dto/sepay-bank-qr-response.dto.js';
import { SepayPaymentResponseDto } from './dto/sepay-payment-response.dto.js';
import { PaymentsService } from './payments.service.js';

@ApiTags('Payments')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN_SECURITY)
@Controller('payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(RoleCode.CUSTOMER)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('sepay')
  @ApiOperation({
    summary: 'Initiate SePay checkout for a Booking hold',
    description:
      'Returns a signed HTML form contract. Create a form with method POST, action paymentUrl, and one hidden input per formFields entry, then submit it. Do not navigate to paymentUrl with GET.',
  })
  @ApiCreatedResponse({
    type: SepayPaymentResponseDto,
    description:
      'A new or reusable pending SePay attempt and its signed POST form.',
  })
  @ApiUnauthorizedResponse({ description: 'Bearer access token is missing.' })
  @ApiForbiddenResponse({
    description: 'Booking belongs to another customer or role is not CUSTOMER.',
  })
  @ApiNotFoundResponse({ description: 'Booking was not found.' })
  @ApiConflictResponse({
    description: 'Booking, hold, Payment, amount, or currency is not payable.',
  })
  initiateSepay(
    @CurrentUserDecorator() user: CurrentUser,
    @Body() dto: CreateSepayPaymentDto,
  ): Promise<SepayPaymentResponseDto> {
    return this.payments.initiateSepay(user.id, dto.bookingId);
  }

  @Post('sepay/bank-qr')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Start or resume Bank QR checkout' })
  @ApiCreatedResponse({ type: SepayBankQrResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid checkout request.' })
  @ApiUnauthorizedResponse({ description: 'Bearer access token is missing.' })
  @ApiForbiddenResponse({
    description: 'Booking belongs to another customer or role is not CUSTOMER.',
  })
  @ApiNotFoundResponse({ description: 'Booking was not found.' })
  @ApiConflictResponse({
    description:
      'Booking is not payable, Bank QR is disabled, or Hosted Checkout is active.',
  })
  @ApiServiceUnavailableResponse({
    description: 'Bank QR account configuration is unavailable.',
  })
  initiateBankQr(
    @CurrentUserDecorator() user: CurrentUser,
    @Body() dto: CreateSepayPaymentDto,
  ): Promise<SepayBankQrResponseDto> {
    return this.payments.initiateBankQr(user.id, dto.bookingId);
  }

  @Get('sepay/bank-qr')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Read an existing Bank QR checkout' })
  @ApiOkResponse({ type: SepayBankQrResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid Booking ID.' })
  @ApiUnauthorizedResponse({ description: 'Bearer access token is missing.' })
  @ApiForbiddenResponse({
    description: 'Booking belongs to another customer or role is not CUSTOMER.',
  })
  @ApiNotFoundResponse({
    description: 'Booking or active Bank QR attempt was not found.',
  })
  @ApiConflictResponse({ description: 'The checkout is no longer payable.' })
  getBankQr(
    @CurrentUserDecorator() user: CurrentUser,
    @Query() dto: CreateSepayPaymentDto,
  ): Promise<SepayBankQrResponseDto> {
    return this.payments.getBankQr(user.id, dto.bookingId);
  }

  @Get(':paymentId')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Read authoritative Payment and Booking state',
    description:
      'Customer-owned status endpoint for payment result UX. Browser callback query parameters are not proof of payment.',
  })
  @ApiOkResponse({ type: PaymentResultResponseDto })
  @ApiUnauthorizedResponse({ description: 'Bearer access token is missing.' })
  @ApiForbiddenResponse({
    description: 'Payment belongs to another customer or role is not CUSTOMER.',
  })
  @ApiNotFoundResponse({ description: 'Payment was not found.' })
  getPayment(
    @CurrentUserDecorator() user: CurrentUser,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
  ): Promise<PaymentResultResponseDto> {
    return this.payments.getPaymentResult(user.id, paymentId);
  }
}
