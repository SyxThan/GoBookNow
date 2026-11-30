import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { AdminBankTransactionsController } from './admin-bank-transactions.controller.js';
import { AdminBankTransactionsService } from './admin-bank-transactions.service.js';
import { AdminTransactionsController } from './admin-transactions.controller.js';
import { AdminTransactionsService } from './admin-transactions.service.js';

@Module({
  imports: [AuditModule, AuthModule, PaymentsModule],
  controllers: [AdminTransactionsController, AdminBankTransactionsController],
  providers: [AdminTransactionsService, AdminBankTransactionsService],
})
export class AdminTransactionsModule {}
