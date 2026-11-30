import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RoleCode } from '../auth/constants/role.constants.js';
import { CurrentUserDecorator } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import type { CurrentUser } from '../auth/types/jwt-payload.type.js';
import { SWAGGER_ACCESS_TOKEN_SECURITY } from '../swagger.js';
import { AdminBankTransactionsService } from './admin-bank-transactions.service.js';
import {
  AdminBankTransactionsQueryDto,
  MatchAdminBankTransactionDto,
  ResolveAdminBankTransactionDto,
} from './dto/admin-bank-transactions.dto.js';

@ApiTags('Admin Bank Transactions')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN_SECURITY)
@ApiForbiddenResponse({ description: 'ADMIN role required' })
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(RoleCode.ADMIN)
@Controller('admin/bank-transactions')
export class AdminBankTransactionsController {
  constructor(private readonly transactions: AdminBankTransactionsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List bank transactions for reconciliation' })
  @ApiOkResponse({
    description: 'Paginated ledger rows with masked account numbers',
  })
  list(@Query() query: AdminBankTransactionsQueryDto) {
    return this.transactions.list(query);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Inspect a bank transaction and reconciliation history',
  })
  @ApiOkResponse({
    description: 'Masked ledger facts, conflicts, refund and audit summaries',
  })
  @ApiNotFoundResponse({ description: 'Bank transaction not found' })
  detail(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.transactions.detail(id);
  }

  @Post(':id/match')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Apply a verified bank transaction to an eligible Bank QR attempt',
  })
  @ApiOkResponse({
    description: 'Current ledger detail after audited settlement',
  })
  @ApiNotFoundResponse({
    description: 'Bank transaction or Bank QR attempt not found',
  })
  @ApiConflictResponse({
    description: 'Bank transaction or target is incompatible with settlement',
  })
  match(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @CurrentUserDecorator() user: CurrentUser,
    @Body() input: MatchAdminBankTransactionDto,
  ) {
    return this.transactions.match(id, user.id, input);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Record a discrepancy disposition without changing the financial state',
  })
  @ApiOkResponse({ description: 'Current ledger detail after the audit event' })
  @ApiNotFoundResponse({ description: 'Bank transaction not found' })
  @ApiConflictResponse({
    description: 'The current ledger state does not require review',
  })
  resolve(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @CurrentUserDecorator() user: CurrentUser,
    @Body() input: ResolveAdminBankTransactionDto,
  ) {
    return this.transactions.resolve(id, user.id, input.reason);
  }
}
