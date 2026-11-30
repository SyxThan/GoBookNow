# Audit GoBookNow Bank QR

Ngày audit 2026-11-30. Baseline `4fcd748b3db393b5e233c61b2520457dfffcc81e` từ `origin/feat/frontend-neo-brutalism`. Báo cáo chỉ mô tả kết quả M00. Xem [kế hoạch migration](SEPAY_BANK_QR_MIGRATION.md) để theo dõi các cổng triển khai.

## Preflight

- Repository gốc `D:/AIWebApplication/GoBookNow`, branch `feat/frontend-neo-brutalism`. File chưa được Git theo dõi duy nhất là `docs/SEPAY_BANK_QR_MIGRATION.md`. Nội dung gốc đã được sao chép nguyên byte sang `docs/payments/SEPAY_BANK_QR_MIGRATION.md` trong worktree riêng `D:/AIWebApplication/GoBookNow-sepay-bank-qr` trước khi cập nhật tiến độ. SHA-256 bản gốc `82F6067CE4C10595946BEF1A05E723369D2F2BB06484878FF82D53C107979A1C`.
- `origin` là `SyxThan/GoBookNow`, nhánh mặc định là `main`. `origin/develop` tại `30ede8e` có merge PR #48 và thiếu 4 commit ở branch đang chạy. Baseline chứa booking history và checkout từ trang tracking trong [PR #49](https://github.com/SyxThan/GoBookNow/pull/49), đang mở vào `develop` khi audit. Chọn baseline hiện hành để xét cả hai đường khởi tạo checkout. Khi hạ cánh sau này cần kiểm tra lại ancestry và trạng thái PR #49.
- Quy ước hiện có gồm branch `feat/<tính-năng>`, Conventional Commits và `.github/pull_request_template.yml`. Nhánh tích hợp `feat/sepay-bank-qr`. Dùng nhánh module dạng `feat/sepay-bank-qr-m00-audit` vì Git không cho một ref vừa là branch vừa là prefix thư mục của branch khác. Quyền GitHub là ADMIN tại thời điểm audit. Ruleset `develop` đang disabled, chưa có ruleset áp dụng cho nhánh tích hợp theo dữ liệu đọc được. Kiểm tra lại trước khi merge.
- `.github/workflows/ci.yml` chạy quality và PostgreSQL integration (có Redis và chạy lại theo thứ tự xáo trộn). `e2e.yml` chạy browser journeys với PostgreSQL riêng. `frontend-visual.yml` chạy Chromium Windows, so sánh ảnh và accessibility. Baseline giới hạn PR base của cả ba ở `develop`/`main` và không có trigger push cho nhánh Bank QR. M00 thêm nhánh tích hợp vào PR và push allowlist của Quality/PostgreSQL và browser E2E. Visual Windows được theo dõi ở M05/M08 do lỗi runner hiện hữu.

## A. Đã xác minh từ mã nguồn

### Hosted Checkout hiện hành

```mermaid
sequenceDiagram
    participant C as Checkout hoặc Booking Tracking
    participant P as PaymentsController / PaymentsService
    participant S as SePay Gateway
    participant I as SepayIpnController / SepayIpnService
    participant D as PostgreSQL
    C->>P: POST /api/v1/payments/sepay (bookingId)
    P->>D: Khóa Booking, kiểm tra owner và hold, lấy Payment và attempt
    P-->>C: paymentUrl và signed formFields
    C->>S: POST form Hosted Checkout
    S->>I: POST /api/v1/webhooks/sepay/ipn
    I->>I: X-Secret-Key, loại sự kiện, trạng thái, VND và reference
    I->>D: Match rồi khóa aggregate và settlement
    I->>D: Phát hành Ticket sau khi settlement commit
    I-->>S: HTTP 200 và success true
    C->>P: GET /api/v1/payments/:paymentId
    P-->>C: Trạng thái Payment và Booking từ DB
```

- `apps/backend/src/payments/payments.controller.ts` có `PaymentsController.initiateSepay` cho khách hàng và route đọc Payment theo chủ sở hữu. `payments.service.ts` có `PaymentsService.initiateSepay` và `createOrReuseAttemptInTransaction`. Service khóa Booking, kiểm tra `PENDING_PAYMENT`/`HELD`, tạo hoặc dùng lại một Payment và attempt `PENDING` theo provider/hạn. Reference hiện có dạng `GBK` + 16 ký tự hex viết hoa, sinh bằng 8 byte ngẫu nhiên. Hạn attempt theo Booking. `getDatabaseNow` dùng `NOW()` của transaction, nên thời gian có thể cũ nếu chờ khóa.
- `apps/backend/src/payments/providers/sepay/sepay-payment.provider.ts` có `SepayPaymentProvider.createCheckout`, dùng `sepay-pg-node` ký các trường HTML form POST. `sepay-ipn.controller.ts` và `sepay-ipn-auth.guard.ts` xác thực header `X-Secret-Key` bằng phép so sánh constant-time. `sepay-ipn.service.ts` và `sepay-transaction.normalizer.ts` xử lý `ORDER_PAID` với CAPTURED, PAYMENT, APPROVED. `sepay-vnd-amount.ts` chuẩn hóa VND thành BigInt. `payment-matching.service.ts` đối chiếu reference/provider/currency/amount và kiểm tra provider transaction ID. Redirect success, cancel và error chỉ ảnh hưởng thông báo phía web.
- `payment-settlement.service.ts` có `PaymentSettlementService.settleInTransaction` và `lockAggregate`. Thứ tự khóa Booking → Payment → Attempt → Reservation/BookingItem → VoucherClaim, rồi đọc `clock_timestamp()`. Ghi có điều kiện và kiểm tra số hàng trước commit. Legacy có thể ghi Payment/Attempt `SUCCEEDED` khi Booking hết hạn, hủy hoặc gặp trạng thái không nhất quán. `BOOKING_EXPIRED` tạo Refund `SYSTEM_CORRECTION` với khóa `late-payment:<attemptId>`. Luồng Bank QR phải giữ các khoản nhận chưa phân bổ riêng theo giao dịch ngân hàng.
- `apps/backend/src/tickets/ticket.service.ts` có `TicketService.issueTicketsForBooking`, transaction riêng khóa Booking, yêu cầu `CONFIRMED` và Reservation khớp từng item, dùng `createMany(skipDuplicates)` với sequence ổn định và kiểm tra tổng số vé. IPN trả lỗi nếu issuance lỗi và cho replay sửa phần vé thiếu trên `ALREADY_CONFIRMED`.

### Schema và migration hiện hành

Schema tại `apps/backend/prisma/schema.prisma`. Các trường tiền là `BigInt` VND. Snapshot Booking/BookingItem được lập lúc giữ chỗ.

| Model và trạng thái | Field, constraint và index liên quan |
| --- | --- |
| `Payment`, PENDING/SUCCEEDED/EXPIRED/CANCELLED | `bookingId` unique, `amount`, `currency`, `succeededAt`. Index `status`, `(status,succeededAt)`, `createdAt`. |
| `PaymentAttempt`, thêm FAILED, provider SEPAY | `paymentId`, `merchantReference` unique `VARCHAR(64)`, `providerTransactionId` nullable `VARCHAR(128)`, unique `(provider,providerTransactionId)`, `amount/currency/expiresAt`. Index `(paymentId,createdAt)`, `(paymentId,status)`, `(provider,status)`, `expiresAt`. Hiện chưa có phương thức, bank snapshot hay QR data. Migration `20260927093459_payment_schema` kiểm tra amount không âm. |
| `PaymentReconciliation` | Lưu ngoại lệ với `receivedAmount`, `merchantReference`, `resolvedAt`. Unique `(provider,providerTransactionId,merchantReference,receivedAmount,currency)`, index `(resolvedAt,createdAt)` và `paymentId`. Migration `20261022090000_payment_reconciliation` kiểm tra amount dương và currency chuẩn 3 chữ. Đây là bảng ngoại lệ, không cung cấp định danh ledger cho mọi giao dịch. |
| `Booking`, PENDING_PAYMENT/CONFIRMED/EXPIRED/CANCELLED | Unique `bookingCode`, `(customerId,idempotencyKey)`. Index `(customerId,createdAt)`, `(customerId,status)`, `(vendorId,createdAt)`, `(vendorId,status)`, `voucherId`, `status`. Amount snapshot gross/discount/net/platform fee/vendor và `expiresAt`. |
| `BookingItem` và `Reservation`, HELD/CONFIRMED/EXPIRED/RELEASED | `BookingItem` có index `bookingId`, `serviceId`, `slotId`. Reservation unique `bookingItemId`, có `slotId`, `quantity`, `expiresAt`. Index `slotId`, `(slotId,status)`, `(slotId,status,expiresAt)`, `(status,expiresAt)`. Migration `20260926050302_booking_schema` kiểm tra số lượng dương và tiền không âm. |
| `Ticket`, ISSUED/CHECKED_IN/VOIDED | Unique `ticketCode`, `tokenNonce`, `(bookingItemId,sequenceNo)`. Index `bookingItemId`, `checkedInByUserId`, `status`. Migration `20261012021113_ticket_domain` kiểm tra sequence và token version dương. |
| `Refund`, PENDING/SUCCEEDED/CANCELLED, FULL/PARTIAL | Reason BOOKING_CANCELLATION/MANUAL_ADJUSTMENT/SYSTEM_CORRECTION. Unique `idempotencyKey`, index `paymentId`, `(paymentId,status)`, `status`. Migration `20261016090000_refund_domain` kiểm tra amount dương. `BookingCancellation` unique `bookingId`, `idempotencyKey`, `refundId`. |

### Hold, refund và commission

- `apps/backend/src/bookings/bookings.service.ts` có `BookingsService.hold` và `createHoldInTransaction`. `capacity.service.ts` khóa Slot rồi Service theo ID tăng dần, đọc thời gian DB và tính tổng `CONFIRMED` + `HELD` còn hạn. Transaction tạo Booking, BookingItem, Reservation và VoucherClaim nếu có. Mặc định giữ 10 phút. Không có bộ đếm capacity được tăng lại lúc xác nhận.
- `apps/backend/src/bookings/expiration/booking-expiration.service.ts` có `sweepExpiredBookings`, `findExpiredCandidates` và `expireLockedBooking`. Scheduler mặc định 60 giây, batch 100. `FOR UPDATE SKIP LOCKED` và recheck Booking, bỏ qua Payment `SUCCEEDED`, hết hạn Reservation/Booking và giải phóng VoucherClaim. Sweep giữ nguyên trạng thái Payment/Attempt.
- `apps/backend/src/bookings/cancellation/booking-cancellation.service.ts` có `BookingCancellationService.cancel` và dùng `calculateBookingRefund` trên policy snapshot và amount từng item sau voucher. Giải phóng Reservation và void Ticket trong cùng transaction, tạo Refund `PENDING` nếu có nghĩa vụ. `apps/backend/src/refunds/refund.service.ts` khóa Payment rồi Refund. `createRefundObligation` yêu cầu Payment `SUCCEEDED` và giới hạn tổng `PENDING + SUCCEEDED`. `markRefundSucceeded` có idempotency nhưng hiện không yêu cầu actor hoặc bằng chứng. Tìm thấy caller trong test, chưa thấy caller production.
- `apps/backend/src/bookings/commission.calculator.ts` dùng bigint và basis points trên net sau voucher. Migration `20261020120000_vendor_commission_snapshot` giữ snapshot legacy nullable và kiểm tra platform fee + vendor amount bằng net. `VendorBookingsService` và `VendorAnalyticsService` dùng snapshot và Refund `SUCCEEDED` để tính số giữ lại. Schema `Vendor` hiện không có cấu hình tài khoản nhận tiền hoặc payout.

### Frontend và Admin

- `apps/frontend/src/app/bookings/checkout/booking-checkout-client.tsx` `BookingCheckoutClient` và `apps/frontend/src/app/bookings/[bookingId]/booking-tracking-panel.tsx` `BookingTrackingPanel` đều khởi tạo Hosted Checkout và gọi `submitExternalPaymentForm`. `packages/api-client/src/api-client.ts` có `SePayInitiationResponse`, `initiateSePayPayment`, `getPaymentResult`. Legacy response dùng `method: POST` cho HTTP form, amount dạng chuỗi thập phân. Dùng discriminator riêng cho phương thức thanh toán ở contract mới.
- `apps/frontend/src/app/payment/result/payment-result-client.tsx` và `apps/frontend/src/lib/payment-result-state.ts` poll trạng thái Payment mỗi 2,5 giây khi trang hiện, đến khoảng hai phút sau expiry hoặc mount, tùy mốc muộn hơn. Trang tracking poll Booking mỗi 5 giây và đã có offset từ `CustomerBooking.serverTime`. Checkout cũ giữ draft/hold trong `sessionStorage` và dùng đồng hồ client. QR thanh toán cần khôi phục active attempt từ backend sau tải lại, mở lại và đổi phiên. Ảnh QR vé hiện có là credential sau xác nhận. CSP Report-Only trong `packages/api-client/src/next-config.ts` cần được kiểm tra nếu QR dùng origin bên ngoài.
- `apps/backend/src/admin-transactions/admin-transactions.controller.ts` `AdminTransactionsController` chỉ có GET list/summary/detail, JWT và `ADMIN`. `apps/admin-console/src/features/transactions/transactions-client.tsx`, route chi tiết `transaction-detail-client.tsx` và `packages/api-client/src/admin-transactions.ts` hiển thị Payment, attempt, Refund và timeline. Giao dịch chưa gắn Payment cần danh sách riêng. `apps/backend/src/audit/audit.service.ts` có `AuditService.create(event, transaction)` dùng được trong transaction nghiệp vụ.

## B. Rủi ro suy ra, cần kiểm thử

1. Hai attempt khác nhau có thể vượt qua `PaymentMatchingService` khi Payment còn `PENDING`. Sau khi lấy khóa, settlement cũ vẫn có nhánh ghi attempt thứ hai `SUCCEEDED` khi Payment và Booking đã thành công. M04 cần chọn giao dịch thắng dưới khóa Booking, xử lý cả cạnh tranh Bank QR với Hosted Checkout và phân bổ khoản thứ hai vào đối soát.
2. Expiration dùng cùng khóa Booking với settlement. Tuy nhiên Hold mới dùng khóa Slot/Voucher, còn settlement cũ khóa Reservation/VoucherClaim. Một xác nhận kiểm tra hạn ngay trước expiry có thể commit sau Hold mới đã tính capacity/quota sau expiry. Cần test điều khiển thứ tự giữa hai transaction và thống nhất thứ tự khóa Slot/Voucher trước thời điểm kiểm tra cuối. `SlotsService.update/transition` có thứ tự Service→Slot, cần xem xét nguy cơ deadlock trước khi thêm khóa.
3. Không lặp lại side effect sau ACK. Với Bank QR, persist ledger trước ACK, khóa và phân loại theo định danh provider, đồng thời bảo đảm lỗi ở Ticket có đường phục hồi bền vững hoặc rollback chung. Duy trì đường sửa Ticket qua replay của Gateway.
4. Khoản muộn, thiếu, thừa, sai tài khoản, sai reference và chiều ra cần lưu để đối soát. Refund Booking dùng cap Payment đã thu. Khoản ngân hàng chưa phân bổ cần cap độc lập theo số nhận, quyền phê duyệt và bằng chứng riêng. Không tự cập nhật Payment thành công để đáp ứng điều kiện của Refund hiện hành.
5. Bank Webhook và Gateway dùng hai không gian transaction ID. M01 chọn định danh ledger Bank riêng, giữ unique legacy trên PaymentAttempt. M03 giữ nguyên bản ghi gốc khi nhận cùng ID với dữ kiện mới và đưa xung đột xác thực vào đối soát. M06 bảo đảm một khoản thu chỉ được hoàn từ một nguồn số dư, kể cả sau phân bổ thủ công.
6. M06 chỉ cho manual matching qua điều kiện và khóa của M04, ghi actor và quyết định trong cùng transaction. Sau khi từng tạo Bank QR attempt, bản rollback phải hỗ trợ cả hai method và Bank receiver, đồng thời tắt flag tạo QR. Bản trước M01 có thể tái sử dụng nhầm Bank QR attempt vì chỉ lọc provider, trạng thái và hạn.

## C. Contract công bố và quyết định còn mở

- Bank Webhook là HTTP POST từ tài khoản ngân hàng liên kết. HMAC dùng `X-SePay-Timestamp` theo giây, `X-SePay-Signature: sha256=<hex>`, ký `timestamp + '.' + raw body`, cửa sổ ±300 giây. API Key dùng `Authorization: Apikey <key>`. `apps/backend/src/security/configure-http.ts` có parser Express tùy chỉnh, `main.ts` tắt parser mặc định. Nếu chọn HMAC, giữ byte gốc tại route mới. Không chia sẻ Gateway guard. Kiểm tra giới hạn body và chính sách rate-limit ở `apps/backend/src/security/rate-limit.ts`. [Bank authentication](https://developer.sepay.vn/vi/sepay-webhooks/xac-thuc) · [Gateway IPN](https://developer.sepay.vn/vi/cong-thanh-toan/IPN)
- Payload công bố gồm `id` số nguyên, `gateway`, `transactionDate` giờ Việt Nam, `accountNumber`, `subAccount` rỗng hoặc null, `code` có thể null, `content`, `description`, `transferType` in/out, `transferAmount`, `accumulated`, `referenceCode` có thể rỗng. Giữ ID chính xác dạng chuỗi và tránh parse số vượt độ chính xác. ACK là `success:true` với HTTP 200/201 trong 30 giây. Một số cấu hình cũ yêu cầu 201. Lỗi mạng luôn retry, lỗi HTTP non-2xx phụ thuộc setting, 2xx body sai không auto-retry theo tài liệu. Lịch công bố 1/1/2/3/5/8/13 phút, có replay thủ công. [Payload và ACK](https://developer.sepay.vn/vi/sepay-webhooks/tich-hop-webhook) · [Retry](https://developer.sepay.vn/vi/sepay-webhooks/xu-ly-loi) · [Ghi chú ACK cũ](https://docs.sepay.vn/tich-hop-webhooks.html)
- VietQR động có account/bank/amount/description. Tài khoản vật lý, VA, TKP và marker riêng tùy ngân hàng và kết nối. Mã thanh toán có prefix 2–5 ký tự và suffix 1–30 ký tự theo cấu hình. Người dùng chọn tài khoản chính TPBank tập trung và HMAC trong Test Mode. D-03/D-04 cần kiểm chứng config mã thanh toán và một giao dịch mô phỏng. Đề xuất kiểm tra tùy chọn retry non-2xx và phạm vi giao dịch khi tạo webhook. [Tạo QR](https://developer.sepay.vn/vi/tien-ich-khac/tao-qr-code) · [Tài khoản](https://developer.sepay.vn/vi/sepay-webhooks/tai-khoan-ngan-hang) · [Mã thanh toán](https://developer.sepay.vn/vi/sepay-webhooks/cau-hinh-ma-thanh-toan) · [Test Mode](https://developer.sepay.vn/vi/sepay-webhooks/test-mode/bat-dau-nhanh)
- D-05/D-06/D-07 giữ hạn theo Booking/Reservation, chỉ xác nhận đúng amount và ghi nhận khoản muộn riêng. Người dùng chốt D-08 hoàn thủ công, tách duyệt và ghi nhận tiền đã chuyển. API refund là sản phẩm riêng và tài liệu giới hạn hỗ trợ live ở VietinBank doanh nghiệp có bật quyền. D-09 dùng feature flag tạo attempt, giữ tiếp nhận hai kênh trong rollback. D-10 đề xuất API v2 theo account/tháng, cursor UUID. ID webhook dạng số khác UUID v2. `referenceCode` tương ứng `reference_number`. Chỉ tương quan khi tổ hợp account/reference và các dữ kiện tiền, chiều, thời gian đủ phân biệt, giữ trạng thái mơ hồ để điều tra. Chưa kiểm tra quyền API hoặc event sandbox của tài khoản GoBookNow. [Refund API](https://developer.sepay.vn/vi/sepay-api/v2/hoan-tien/hoan-tien-giao-dich) · [API v2 giao dịch](https://developer.sepay.vn/vi/sepay-api/v2/giao-dich/danh-sach) · [Tương quan ID](https://developer.sepay.vn/vi/agents/cli/giao-dich)

## Module và file dự kiến

| Module | Phụ thuộc | File và bằng chứng dự kiến |
| --- | --- | --- |
| M00 Audit | Baseline hiện hành | Tài liệu migration/audit, trigger CI cho nhánh tích hợp, baseline có DB cô lập và rà soát lỗi visual hiện hữu. |
| M01 Domain | M00 và thiết kế M01 được xác nhận | `apps/backend/prisma/schema.prisma`, migration mới theo convention, `test/payment-schema.e2e-spec.ts` hoặc fixture upgrade chuyên biệt. Thêm phương thức có mặc định legacy, snapshot nullable, ledger unique `(provider,providerTransactionId)` và index đối soát; kiểm thử nâng cấp trên DB đã có attempt legacy. Rollback ứng dụng giữ dữ liệu additive. |
| M02 Bank QR | M01 và loại tài khoản/QR đã xác minh | `apps/backend/src/payments/payments.*`, `dto/`, `providers/sepay/`, cấu hình. Lock và lấy giờ DB sau lock, idempotency theo method, amount/backend clock/expiry, mã tham chiếu riêng, không tạo QR cho amount bằng 0. Kiểm tra cấu trúc mã ở dashboard hoặc fixture test đã lọc. Kiểm thử ACK trên receiver ở M03/M08. |
| M03 Bank Webhook | M01 và auth/ACK thực tế | Route/controller/guard/normalizer Bank riêng trong `apps/backend/src/payments/`, `apps/backend/src/security/{configure-http,configuration,rate-limit}.ts`, test auth/raw body/validation/persist-before-ACK/retry. Gateway tiếp tục độc lập. |
| M04 Matching | M01–M03 và cùng contract ledger | `payment-matching.service.ts`, `payment-settlement.service.ts`, `bookings/capacity.service.ts`, `vouchers/vouchers.service.ts` và `tickets/ticket.service.ts` khi tái sử dụng trong transaction. Test cạnh tranh hai method, expiration, capacity, voucher, rollback, late, dedup và Ticket một lần. |
| M05 QR checkout | M02–M04 và trạng thái backend | Cả checkout lẫn booking tracking, payment result và shared API client. Test reload/cross-session, server offset, polling, responsive, accessibility và Hosted POST. |
| M06 Refund và Admin | M04 và quyết định Refund | `refunds`, `admin-transactions`, `audit`, Prisma/migration nếu cần actor/chứng từ, API client, Admin UI. Test quyền, thao tác lặp, FULL/PARTIAL, cap đã thu và cap giao dịch chưa phân bổ. |
| M07 Reconciliation và rollout | M03–M04, quyền API và account verified | Scheduler/job/provider client, `observability`, cấu hình, README/runbook. High water mark và bắt lại khoảng trống, redaction, alert, nhận webhook Bank sau khi tắt flag tạo QR. |
| M08 Verification | M01–M07 đã tích hợp | Synthetic Bank fixtures, suites integration/HTTP E2E/browser, tài liệu API/bàn giao, sandbox account verified, CI và rollback rehearsal. |

## Baseline và DoD M00

- CI lịch sử cùng head SHA trong PR #49: [Quality và tích hợp đạt](https://github.com/SyxThan/GoBookNow/actions/runs/40371612346), [Customer journey E2E đạt](https://github.com/SyxThan/GoBookNow/actions/runs/40371612183), [Visual thất bại](https://github.com/SyxThan/GoBookNow/actions/runs/40371612576). Windows `EPERM` ở Next standalone khi `stat` symlink React; Playwright chưa đến bước screenshot/axe. Các run PR kiểm tra merge ref với `develop`. Đây là kết quả baseline lịch sử, CI module/tích hợp Bank QR theo dõi riêng.
- `apps/backend/test/integration/run.ts` chỉ tải `.env.test`, kiểm tra local test database và opt-in `INTEGRATION_TEST_ALLOW_CLEANUP=1`. Repo dùng PostgreSQL 5433 và Redis 6380 cho integration, PostgreSQL 5434 cho browser. Browser prepare validate/generate/migrate, compile backend, build ba frontend. Script `backend format` ghi toàn cây, nên M01 kiểm tra định dạng các file thay đổi bằng `prettier --check`.
- Subagent A–E đã rà soát chỉ đọc. A/B nêu rủi ro trong mục B. C xác minh hai entry point và khoảng trống Admin. D xác minh CI/test guard. E đối chiếu tài liệu chính thức. Baseline thực chạy được ghi bên dưới khi có kết quả.

| Lệnh | Kết quả |
| --- | --- |
| `docker desktop start --timeout 60` | Lần đầu exit 1 và `docker info` trả HTTP 500. Engine hồi phục sau khi khởi động. Hai project Compose test khởi động thành công và báo healthy. |
| `pnpm install --frozen-lockfile` | Thành công. Lần đầu dùng Node 26.13.0, Prisma cảnh báo phiên bản; browser baseline dùng Node 22.23.5 như major của CI. |
| `pnpm --filter backend test:integration:prepare` | Thành công, validate/generate, apply và kiểm tra đủ 23 migration trên PostgreSQL test sạch. |
| `pnpm --filter backend test:integration` | Thành công, 110 test trong 13 file với PostgreSQL và Redis test. |
| `pnpm test` | Thành công, 480 test gồm backend 349, frontend 106, vendor 22, admin 3. |
| `pnpm lint`, `pnpm typecheck` | Thành công, gồm cả ba frontend và backend. |
| `pnpm --filter backend build`, `pnpm test:e2e:prepare` | Build backend và ba ứng dụng Next thành công; đầy đủ 23 migration trên PostgreSQL browser riêng. |
| `pnpm test:e2e` | Thành công, 16 browser journeys Chromium desktop/mobile trên bốn origin loopback, dữ liệu và IPN synthetic. |
| `pnpm --filter backend test:e2e` | Thành công, 290 test HTTP trong 25 file trên Node 22 và PostgreSQL/Redis test sau khi dùng đủ biến môi trường synthetic trong workflow CI. Lần đầu thiếu `JWT_ACCESS_SECRET`, 168 pass và 122 skip do lỗi khởi tạo 13 suite. |
| `pnpm --filter backend test:ipn-proxy` | Thành công, 2 test sau khi tắt tự chạy lại install của pnpm trong worktree đã cài frozen. Lần thử song song gặp `ERR_PNPM_EPERM` ở bước cài lại, trước khi test chạy. |
| `node scripts/check-secrets.mjs` | Thành công ở baseline, 829 tracked paths và scanner self-check. |

- [x] Có luồng Hosted Checkout, schema/constraint, danh sách file và phân loại rủi ro.
- [x] Đọc tài liệu provider và tách bằng chứng công bố với cấu hình tài khoản chưa thấy.
- [x] Người dùng chốt một tài khoản chính TPBank cho GoBookNow, HMAC-SHA256 trong Test Mode và Refund thủ công có audit ngày 2026-11-30. SePay công bố TPBank hỗ trợ tiền vào tài khoản chính cho các loại khách hàng cá nhân, hộ kinh doanh và doanh nghiệp. [Ma trận tài khoản SePay](https://developer.sepay.vn/vi/sepay-webhooks/tai-khoan-ngan-hang)
- [x] Baseline local gồm unit, PostgreSQL integration, HTTP E2E, Chromium, build, lint và typecheck đã đạt. Kiểm thử sự kiện Bank sandbox thuộc M03/M08.
- [x] Commit `9f36ee908038cb1083e89283bc2fe8500666e058` đã push. PR #50 đã merge tại `b3e50b20789351bff3da15a11434cd038849d705`, cả ba check đạt trước và sau merge. [PR #50](https://github.com/SyxThan/GoBookNow/pull/50) · [CI tích hợp](https://github.com/SyxThan/GoBookNow/actions/runs/46353783394) · [E2E tích hợp](https://github.com/SyxThan/GoBookNow/actions/runs/46353783410)
