import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminRefundsController } from './admin-refunds.controller.js';
import { AdminRefundsService } from './admin-refunds.service.js';
import { RefundService } from './refund.service.js';

@Module({
  imports: [AuthModule, AuditModule],
  controllers: [AdminRefundsController],
  providers: [RefundService, AdminRefundsService],
  exports: [RefundService],
})
export class RefundsModule {}
