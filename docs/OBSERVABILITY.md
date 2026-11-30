# Logging and Sentry

## Runtime architecture

NestJS 12 uses one `JsonLogger` implementation for Nest framework/domain logs
and explicit application events. `main.ts` supplies it before dependency
initialization. No second Pino/Winston/Observe pipeline runs. stdout contains
one JSON object per line; the log collector owns rotation, access and retention.
Free-text Nest messages become stable `application.*` events instead of exposing
arbitrary strings or raw Prisma exceptions. Production debug logs are disabled.

`AsyncLocalStorage` scopes each request. The API always generates its canonical
UUID `requestId` and returns `X-Request-Id`, including errors. A valid incoming
UUID is retained separately as `clientCorrelationId`; it cannot replace the
canonical identifier. Invalid incoming identifiers are discarded. Logs use the
matched route template, never the URL query. Unmatched routes use `/unmatched`.

`userId` is bound only after JWT verification and current ACTIVE-user lookup,
or successful login. Booking/payment identifiers are bound after authorized
lookup or committed writes, never from untrusted body/query/header fields.
Concurrent request context is isolated; completion events retain their context.
The expiration worker creates `jobType=booking.expiration` and a fresh `jobId`.
A scheduled job has no invented HTTP request or user. Invocations originating
inside a request retain its correlation context.

Example (synthetic UUIDs):

```json
{"timestamp":"2026-10-26T00:00:00.000Z","level":"info","service":"gobook-backend","environment":"production","message":"payment.initiated","event":"payment.initiated","requestId":"11111111-1111-4111-8111-111111111111","userId":"22222222-2222-4222-8222-222222222222","bookingId":"33333333-3333-4333-8333-333333333333","paymentId":"44444444-4444-4444-8444-444444444444","amount":"500000","currency":"VND"}
```

Events include `http.completed`, `http.unexpected_error`, `auth.login.failed`,
`auth.login.succeeded`, `booking.hold.created`, `booking.expiration.started`,
`booking.expiration.completed`, `booking.expiration.failed`, `payment.initiated`,
`payment.webhook.received`, `payment.webhook.rejected`, `payment.succeeded`,
`payment.late_success`, `payment.reconciliation_required`,
`ticket.issuance.completed`, `ticket.checked_in`, and the existing stable
`refund_obligation_created`, `refund_succeeded`, `refund_cancelled` events.
Repeated ticket repair can emit issuance completion for existing tickets; it
does not mean additional tickets were created. Transaction commit precedes
success events. Financial amounts are decimal strings, never floating point.

## Privacy contract

Logger metadata is an allowlist: UUID identifiers, operational numeric counts,
normalized route/method/status, stable reason/event/error names, currency and
string amount. Nested objects, request/response bodies, arbitrary error messages
and stacks are excluded. No Authorization, cookies, JWTs, refresh tokens,
passwords, email/name/phone, IP addresses, database URLs, SQL, SePay secrets,
signed checkout form fields, provider raw payloads, bank data, QR credentials,
ticket nonce/signature, session storage, or idempotency keys are logged.

Amounts and internal UUIDs are operationally sensitive: restrict collector and
Sentry project access and define retention according to deployment policy.
This implementation deliberately sacrifices raw error text/stack variables for
privacy. Error types, source filenames/line numbers and correlated events remain
available for diagnosis. Do not pass untrusted values as trusted event/reason
metadata or add raw payload breadcrumbs.

## Official SDKs and configuration

Installed `@sentry/nestjs` and `@sentry/nextjs`: **11.9.0**, compatible with the
installed NestJS 12 / Next.js 16.3.5 / Node 22 runtime. SDK 11 uses explicit
`dataCollection`; older `sendDefaultPii` recipes are not applicable. All sensitive
collection categories are disabled, including headers, bodies, cookies, user
information, SQL, URL queries, variables, frame source, queues, GraphQL and AI/MCP
content. Breadcrumbs, Sentry logs and metrics are dropped. No Session Replay is
installed. Streamed spans have generic names and empty attributes/links.

Backend `src/instrument.ts` initializes before AppModule. Production script
preloads `dist/instrument.js` with Node `--import` before `dist/main.js`. Supply
runtime monitoring environment through the process/container before startup;
do not rely on late ConfigModule dotenv loading for this early initializer.
Nest's global exception filter owns HTTP capture; no additional global Sentry
exception filter is registered. Expected 4xx/domain errors are not captured;
the SDK filter also excludes manually captured Nest 4xx. An unexpected HTTP 5xx
returns a generic Vietnamese message, code and requestId. Job failures are
captured at their service boundary. SDK identity deduplication avoids reporting
the same Error object repeatedly.

Frontend uses `src/instrumentation-client.ts` before hydration,
`src/instrumentation.ts` for Node server startup/request errors,
`sentry.server.config.ts`, and App Router `error.tsx` / `global-error.tsx`.
Boundaries render a safe retry UI. API 5xx errors carry the backend requestId and
are reported once; expected 400/403/409/429 responses are not reported. 429 gets
a retry message. No global Sentry user is retained between customer sessions.

Error events are reconstructed using an allowlist: safe environment/release,
service, validated application IDs, generic exception text/type, filename/line
number. Raw request/user/extra/breadcrumb/context payloads are dropped. Filenames
lose hosts, query strings, variables and full filesystem prefixes. Do not put
personal data in environment or release names.

Backend runtime: `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`,
`SENTRY_TRACES_SAMPLE_RATE` (0..1, default **0**). Missing DSN disables sending;
invalid optional monitoring configuration and transport failures cannot change
business responses. SDK work is asynchronous; handlers do not await flush.

Frontend browser equivalents use `NEXT_PUBLIC_SENTRY_*`; these values are public
and compiled at build time. Server runtime variables remain `SENTRY_*`.
`SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` are build-only values supplied
by CI secret storage. Never prefix an auth token with `NEXT_PUBLIC_`. Source map
upload is disabled without a token; uploaded maps are deleted from build output.
Use an identical release identifier on frontend/backend/build to join releases.
Start with tracing zero; tune deliberately after staging privacy review.

## Troubleshooting and verification

1. Customer reports the displayed **Mã hỗ trợ** UUID on an API error.
2. Search backend JSON logs by canonical `requestId`; inspect route/status and
   trusted userId/bookingId/paymentId. Never ask the customer for a QR or token.
3. Search Sentry `contexts.application.requestId` for matching unexpected errors.
   A frontend API error and its backend event share this identifier. Frontend
   outgoing correlation ID remains separately searchable in backend logs.
4. Check related safe domain events and release; preserve financial truth from
   the database, not browser return hints or monitoring data.

Tests use the **real SDK with an in-memory transport**, synthetic DSNs and
controlled exceptions. They verify one capture, 4xx exclusion, privacy, React
boundary rendering, request correlation, concurrent ALS isolation and failing
monitoring transport during real Hold/Payment/IPN settlement. Fixture routes
exist only in test modules. No production diagnostic route is exposed.

To verify an actual remote project: configure staging DSNs and release using
deployment secrets, temporarily capture a controlled synthetic Error in a
non-public staging test harness, confirm exactly one event and matching UUID,
inspect all event/span fields for excluded data, then remove the harness. Check
source map resolution and denied frontend Origins. Never intentionally fail a
real customer payment. **Remote delivery, dashboards, alerts, source map upload
and staging privacy have not been verified locally.** No live Sentry account or
DSN is required to run this repository's tests.

## Bank QR recovery and alerts

Set `SEPAY_BANK_RECONCILIATION_ENABLED=true` to enable recovery and monitoring
for the current database. This setting defaults to false and is independent of
`SEPAY_BANK_QR_ENABLED`, the flag for new QR attempts. See the [Bank QR runbook](payments/SEPAY_BANK_QR_RUNBOOK.md)
for deployment, rollback and operating thresholds.

Filter backend stdout JSON by deployment environment and database scope. Recovery
uses `jobType=payment.bank_reconciliation` and each enabled process emits
`payment.bank_reconciliation.scheduled` at startup. A tick emits
`payment.bank_reconciliation.completed` with `candidateCount`,
`attemptedCount`, `failedCount`, `batchSize` and `durationMs`. Watch
`payment.bank_reconciliation.failed` for sweep failures,
`payment.bank_reconciliation.item_failed` for per-item failures and
`payment.bank_reconciliation.skipped` with `PREVIOUS_SWEEP_RUNNING` for overlap.
Per-item failure logs use an internal ledger UUID and a sanitized error code.
A successful recovery tick measures attempts to process receipts. Read the
monitoring heartbeat and use Admin or the database to verify settlement.

Track ingress event rates separately: `payment.bank_webhook.received`,
`payment.bank_webhook.duplicate`, `payment.bank_webhook.conflict` and
`payment.bank_webhook.rejected`. Correlate `http.completed` status codes for
the Bank webhook route with `payment.bank_settlement.processed` status/reason.
Alert on authentication failures, conflicts and sustained non-2xx responses;
duplicate deliveries alone do not mean duplicate money or ticket issuance.
These event rates describe traffic reaching GoBookNow and cannot establish
whether the provider has transactions missing from this database.

Monitoring runs after recovery even if recovery failed. It uses
`jobType=payment.bank_monitoring` and emits the following signals.

| Event | Collector signal |
| --- | --- |
| `payment.bank_monitoring.heartbeat` | INFO with aggregate gauges after a complete snapshot, including when counts are zero. |
| `payment.bank_monitoring.alert` | WARN with reason `BANK_RECONCILIATION_REQUIRED` when any of `staleReceivedCount`, `overdueExceptionCount`, `unresolvedConflictCount`, or `overdueRefundCount` is positive. |
| `payment.bank_monitoring.failed` | Sanitized ERROR for a failed snapshot. No heartbeat from that run. Unexpected failures use the existing Sentry error path when configured. |

| Gauge fields | Interpretation |
| --- | --- |
| `receivedCount`, `staleReceivedCount`, `oldestReceivedAgeSeconds` | Ledger entries still `RECEIVED`. Stale threshold defaults to 300 seconds from `receivedAt`. |
| `unresolvedExceptionCount`, `overdueExceptionCount`, `latePaymentCount`, `amountMismatchCount` | Exceptions still requiring disposition. The overdue threshold uses receipt age and defaults to 300 seconds. Late and mismatched counts cover unresolved entries. |
| `unresolvedConflictCount` | Receipts with unresolved delivery conflicts, counted once per ledger entry. |
| `pendingRefundCount`, `approvedPendingRefundCount`, `overdueRefundCount`, `oldestPendingRefundAgeSeconds` | Outstanding Refund and BankRefund obligations. Approved pending is a subset. The default overdue threshold is 86,400 seconds from `requestedAt`. |
| `durationMs` | Monitoring snapshot runtime. |

Configure a missing-heartbeat timer for enabled deployments using the configured
interval (60 seconds by default) with enough margin for scheduling and log
transport. Three missed intervals is a starting threshold. Track long recovery
batches and overlap skips: settlement is sequential, so a larger
batch can take longer than the configured interval even though each database
transaction is bounded. Set the heartbeat window above the observed complete
tick runtime and adjust the batch size before increasing worker concurrency.
Alert on snapshot failures, repeated recovery failures and sustained stale/overdue
counts. Triage unresolved delivery conflicts even if a payment already
succeeded. Set a per-environment owner and route alerts to the payment/finance
queue. Select the latest snapshot per reporter and use the maximum gauge
across reporters for the same database within the observation window.
Summing replicas or heartbeat events inflates the counts.

Collector alerts depend on stdout ingestion. Sentry logs and metrics remain
disabled. Unexpected-error capture adds diagnostics for failures without changing
the business response. No public health endpoint exposes the job state.
Only transactions already in the database can appear in these gauges. Test Mode
API v2 read access is blocked and the job has no provider statement feed.
Validate the collector, alert routing and missing-heartbeat rule in staging
before relying on them. External collector/alert delivery is **NOT VERIFIED**.

## Commands and automation


```powershell
pnpm --filter backend test
pnpm --filter frontend test
pnpm --filter backend typecheck
pnpm --filter frontend typecheck
pnpm --filter backend test:security
pnpm --filter backend test:observability
pnpm --filter backend test:integration
pnpm --filter backend test:payment-edge-cases
pnpm test:e2e:prepare
pnpm test:e2e
```

The focused scripts select integration subsets; unit/privacy tests are already
included in normal unit suites. CI executes the full suites instead of repeating
focused aliases. Redis security tests use dedicated local port **6380**, while
integration PostgreSQL and browser PostgreSQL remain guarded separate databases.
See `SECURITY_HARDENING.md`, `INTEGRATION_TESTING.md` and `E2E_TESTING.md`.

Local Windows installations with a separate frontend pnpm workspace may trigger
pnpm dependency validation before scripts. Synchronize that lockfile if needed;
direct equivalent Node entrypoints are suitable for diagnosis. This does not
require changes to the production dependency verification policy.
