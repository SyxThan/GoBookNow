import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RoleCode } from '../auth/constants/role.constants.js';
import { CurrentUserDecorator } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import type { CurrentUser } from '../auth/types/jwt-payload.type.js';
import { SWAGGER_ACCESS_TOKEN_SECURITY } from '../swagger.js';
import {
  CompleteRefundDto,
  CreateBankRefundDto,
  ListRefundsQuery,
  RefundSourceQuery,
} from './admin-refunds.dto.js';
import { AdminRefundsService } from './admin-refunds.service.js';

@ApiTags('Admin Refunds')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN_SECURITY)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(RoleCode.ADMIN)
@Controller('admin')
export class AdminRefundsController {
  constructor(private readonly refunds: AdminRefundsService) {}

  @Get('refunds')
  @Header('Cache-Control', 'private, no-store')
  list(@Query() query: ListRefundsQuery) {
    return this.refunds.list(query);
  }

  @Get('refunds/:id')
  @Header('Cache-Control', 'private, no-store')
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RefundSourceQuery,
  ) {
    return this.refunds.detail(query.source, id);
  }

  @Post('refunds/:id/approve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RefundSourceQuery,
    @CurrentUserDecorator() user: CurrentUser,
  ) {
    return this.refunds.approve(query.source, id, user.id);
  }

  @Post('refunds/:id/complete')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RefundSourceQuery,
    @Body() body: CompleteRefundDto,
    @CurrentUserDecorator() user: CurrentUser,
  ) {
    return this.refunds.complete(query.source, id, user.id, body);
  }

  @Post('bank-transactions/:id/refunds')
  @Header('Cache-Control', 'private, no-store')
  requestBankRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @Body() body: CreateBankRefundDto,
    @CurrentUserDecorator() user: CurrentUser,
  ) {
    return this.refunds.requestBankRefund(id, user.id, idempotencyKey, body);
  }
}
