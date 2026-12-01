import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { RefundsModule } from '../refunds/refunds.module.js';
import { TicketsModule } from '../tickets/tickets.module.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentMatchingService } from './payment-matching.service.js';
import { PaymentSettlementService } from './payment-settlement.service.js';
import { PaymentsService } from './payments.service.js';
import { SepayBankPaymentService } from './sepay-bank-payment.service.js';
import { SepayBankMonitorService } from './sepay-bank-monitor.service.js';
import { SepayBankReconciliationService } from './sepay-bank-reconciliation.service.js';
import { SepayBankReconciliationScheduler } from './sepay-bank-reconciliation.scheduler.js';
import { SepayBankWebhookAuthGuard } from './sepay-bank-webhook-auth.guard.js';
import { SepayBankWebhookController } from './sepay-bank-webhook.controller.js';
import { SepayBankWebhookService } from './sepay-bank-webhook.service.js';
import { SepayIpnAuthGuard } from './sepay-ipn-auth.guard.js';
import { SepayIpnController } from './sepay-ipn.controller.js';
import { SepayIpnService } from './sepay-ipn.service.js';
import { PAYMENT_CHECKOUT_PROVIDER } from './providers/payment-checkout-provider.js';
import { SepayBankQrProvider } from './providers/sepay/sepay-bank-qr.provider.js';
import { SepayPaymentProvider } from './providers/sepay/sepay-payment.provider.js';

@Module({
  imports: [
    AuditModule,
    AuthModule,
    BookingsModule,
    RefundsModule,
    TicketsModule,
  ],
  controllers: [
    PaymentsController,
    SepayIpnController,
    SepayBankWebhookController,
  ],
  providers: [
    PaymentsService,
    PaymentMatchingService,
    PaymentSettlementService,
    SepayIpnAuthGuard,
    SepayIpnService,
    SepayBankQrProvider,
    SepayBankWebhookAuthGuard,
    SepayBankWebhookService,
    SepayBankPaymentService,
    SepayBankMonitorService,
    SepayBankReconciliationService,
    SepayBankReconciliationScheduler,
    SepayPaymentProvider,
    {
      provide: PAYMENT_CHECKOUT_PROVIDER,
      useExisting: SepayPaymentProvider,
    },
  ],
  exports: [
    PaymentsService,
    PaymentMatchingService,
    PaymentSettlementService,
    SepayBankPaymentService,
  ],
})
export class PaymentsModule {}
