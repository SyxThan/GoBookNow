import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { logger } from '../observability/logger.js';
import { SepayBankMonitorService } from './sepay-bank-monitor.service.js';
import {
  readBankReconciliationInteger,
  SepayBankReconciliationService,
} from './sepay-bank-reconciliation.service.js';

@Injectable()
export class SepayBankReconciliationScheduler
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly enabled: boolean;
  private readonly intervalSeconds: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly reconciliation: SepayBankReconciliationService,
    private readonly monitor: SepayBankMonitorService,
    config: ConfigService,
  ) {
    this.enabled =
      config.get<string>('SEPAY_BANK_RECONCILIATION_ENABLED') === 'true';
    this.intervalSeconds = readBankReconciliationInteger(
      config,
      'SEPAY_BANK_RECONCILIATION_INTERVAL_SECONDS',
      60,
      3_600,
    );
  }

  onModuleInit(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(
      () => void this.runScheduledSweep(),
      this.intervalSeconds * 1_000,
    );
    this.timer.unref?.();
    logger.emit('info', 'payment.bank_reconciliation.scheduled', {
      intervalSeconds: this.intervalSeconds,
    });
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async runScheduledSweep(): Promise<void> {
    if (this.running) {
      logger.emit('warn', 'payment.bank_reconciliation.skipped', {
        reason: 'PREVIOUS_SWEEP_RUNNING',
      });
      return;
    }
    this.running = true;
    try {
      // Each service records its own sanitized failure and keeps its own job context.
      await this.reconciliation.sweepReceived().catch(() => undefined);
      await this.monitor.report().catch(() => undefined);
    } finally {
      this.running = false;
    }
  }
}
