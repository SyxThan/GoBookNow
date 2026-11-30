import { createHmac } from 'node:crypto';
import {
  ServiceUnavailableException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  isSepayBankWebhookPath,
  SepayBankWebhookAuthGuard,
} from './sepay-bank-webhook-auth.guard.js';

const NOW = 1_800_000_000;
const FIXTURE_SECRET = 'local-only-bank-webhook-fixture';
const RAW_BODY = Buffer.from('{ "content": "Tiền thử", "id": 1 }\n');

function signature(rawBody: Buffer, timestamp = String(NOW)): string {
  const signatureHex = createHmac('sha256', FIXTURE_SECRET)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]))
    .digest('hex');
  return `sha256=${signatureHex}`;
}

function context(rawBody: unknown, headers: Record<string, string>) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        body: rawBody,
        get: (name: string) => headers[name],
      }),
    }),
  } as unknown as ExecutionContext;
}

function guard(secret = FIXTURE_SECRET) {
  return new SepayBankWebhookAuthGuard(
    new ConfigService({ SEPAY_BANK_WEBHOOK_SECRET: secret }),
  );
}

describe('SepayBankWebhookAuthGuard', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies the signed bytes without rewriting JSON or Unicode', () => {
    expect(
      guard().canActivate(
        context(RAW_BODY, {
          'X-SePay-Timestamp': String(NOW),
          'X-SePay-Signature': signature(RAW_BODY),
        }),
      ),
    ).toBe(true);

    expect(() =>
      guard().canActivate(
        context(Buffer.from('{"content":"Tiền thử","id":1}'), {
          'X-SePay-Timestamp': String(NOW),
          'X-SePay-Signature': signature(RAW_BODY),
        }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it.each([-300, 300])('allows %is signature clock drift', (drift) => {
    const timestamp = String(NOW + drift);

    expect(
      guard().canActivate(
        context(RAW_BODY, {
          'X-SePay-Timestamp': timestamp,
          'X-SePay-Signature': signature(RAW_BODY, timestamp),
        }),
      ),
    ).toBe(true);
  });

  it.each([String(NOW - 301), String(NOW + 301), `${NOW}000`, `0${NOW}`])(
    'rejects a stale, future or malformed timestamp %s',
    (timestamp) => {
      expect(() =>
        guard().canActivate(
          context(RAW_BODY, {
            'X-SePay-Timestamp': timestamp,
            'X-SePay-Signature': signature(RAW_BODY, timestamp),
          }),
        ),
      ).toThrow(UnauthorizedException);
    },
  );

  it.each([
    '',
    'sha256=abc',
    `sha256=${'0'.repeat(64)}`,
    `sha256=${'z'.repeat(64)}`,
    `sha256=${'0'.repeat(64)}, ${signature(RAW_BODY)}`,
  ])('rejects a missing, malformed or incorrect signature', (signed) => {
    expect(() =>
      guard().canActivate(
        context(RAW_BODY, {
          'X-SePay-Timestamp': String(NOW),
          'X-SePay-Signature': signed,
        }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it.each([undefined, { content: 'parsed' }, Buffer.alloc(0)])(
    'rejects missing or already parsed raw bytes',
    (rawBody) => {
      expect(() =>
        guard().canActivate(
          context(rawBody, {
            'X-SePay-Timestamp': String(NOW),
            'X-SePay-Signature': signature(RAW_BODY),
            'X-Secret-Key': FIXTURE_SECRET,
          }),
        ),
      ).toThrow(UnauthorizedException);
    },
  );

  it('fails closed when the bank signing secret is not configured', () => {
    expect(() => guard(' ').canActivate(context(RAW_BODY, {}))).toThrow(
      ServiceUnavailableException,
    );
  });

  it('uses the same route test for parser and rate limits across Express aliases', () => {
    const route = '/api/v1/webhooks/sepay/bank-transactions';

    expect(isSepayBankWebhookPath(route)).toBe(true);
    expect(isSepayBankWebhookPath(`${route.toUpperCase()}/`)).toBe(true);
    expect(isSepayBankWebhookPath(`${route}/extra`)).toBe(false);
    expect(isSepayBankWebhookPath('/api/v1/webhooks/sepay/ipn')).toBe(false);
  });
});
