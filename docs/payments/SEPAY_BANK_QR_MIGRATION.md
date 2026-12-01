# GoBookNow --- Kế hoạch chuyển đổi SePay sang Bank QR

> **Mục tiêu:** Chuyển từ SePay Hosted Checkout sang **VietQR động +
> SePay Bank Transaction Webhook**, để khách hàng thanh toán ngay trên
> GoBookNow.\
> **Cách dùng:** Cập nhật checkbox, người phụ trách, ngày hoàn thành và
> bằng chứng sau từng công việc. Chỉ đánh dấu hoàn thành khi có
> test/bằng chứng.

## 1. Thông tin tài liệu

  -----------------------------------------------------------------------
  Thuộc tính                          Giá trị
  ----------------------------------- -----------------------------------
  Dự án                               GoBookNow

  Phương án                           `BANK_QR`

  Provider                            SePay

  Nhánh đề xuất                       `feat/sepay-bank-qr`

  Trạng thái                          M00–M06 và M07a hoàn thành;
                                      M07b/M08 chờ quyền và kiểm chứng SePay

  Ngày tạo                            2026-11-30

  Người phụ trách                     Codex; người dùng chốt nghiệp vụ
  -----------------------------------------------------------------------

**Quy ước:** `[ ]` Chưa bắt đầu · `[~]` Đang thực hiện · `[x]` Hoàn
thành · `[!]` Bị chặn/cần quyết định · `[>]` Hoãn/ngoài MVP.

Khi cập nhật, ghi rõ người thực hiện, ngày cập nhật và link
PR/commit/test report.

## 2. Mục tiêu, phạm vi và nguyên tắc

### Mục tiêu

-   [ ] Khách hàng xem QR ngay trên trang checkout GoBookNow, không
    redirect sang Hosted Checkout.
-   [ ] QR chứa đúng tài khoản nhận, số tiền và mã chuyển khoản riêng
    của từng `PaymentAttempt`.
-   [ ] SePay gửi Bank Transaction Webhook về backend.
-   [ ] Backend xác thực, lưu, chống trùng và đối soát giao dịch trước
    khi xác nhận Payment.
-   [ ] Booking/Reservation chỉ được xác nhận khi còn hiệu lực và đáp
    ứng đầy đủ invariant.
-   [ ] Giao dịch muộn, sai nội dung, thiếu/thừa tiền được lưu để xử lý.
-   [ ] Refund có audit trail; tổng Refund thành công không vượt
    Payment.
-   [ ] Hosted Checkout/IPN cũ tiếp tục hoạt động với attempt đã tạo
    trước cutover.
-   [ ] Có reconciliation để phát hiện giao dịch bị bỏ lỡ webhook.

### Ngoài phạm vi MVP

-   [ ] Tự động payout cho Vendor.
-   [ ] Tự động chuyển khoản Refund nếu chưa xác minh API payout.
-   [ ] Hỗ trợ nhiều tài khoản Vendor ngay trong đợt đầu.
-   [ ] Xóa ngay code/schema Hosted Checkout.

### Nguyên tắc bất biến

1.  Backend là nguồn sự thật duy nhất về trạng thái thanh toán.
2.  Không xác nhận Payment dựa trên QR, redirect URL hoặc dữ liệu
    client.
3.  Một provider transaction chỉ được xử lý một lần.
4.  Không xác nhận Payment/Booking hoặc phát hành Ticket hai lần.
5.  Không hồi sinh Booking đã hết hạn vì webhook đến muộn.
6.  Không phát hành Ticket trước khi xác nhận hợp lệ.
7.  Không xóa lịch sử PaymentAttempt, provider transaction, Refund hoặc
    webhook.
8.  Migration ưu tiên additive; legacy chỉ được loại bỏ sau khi không
    còn phụ thuộc.

## 3. Kiến trúc hiện tại và kiến trúc đích

### 3.1. Hosted Checkout hiện tại --- baseline cần xác minh

``` text
Customer -> GoBookNow Checkout
         -> Backend tạo Payment / PaymentAttempt
         -> Backend tạo signed formFields
         -> Frontend POST/redirect sang SePay Hosted Checkout
         -> Khách thanh toán
         -> SePay IPN -> Backend
         -> Đối soát -> Payment / Booking / Reservation
         -> Ticket
```

Đây là baseline được ghi nhận trong tài liệu/trao đổi dự án. Giai đoạn 0
phải xác minh endpoint, DTO, enum, schema và luồng thực tế trong
repository.

### 3.2. Bank QR mục tiêu

``` text
Customer -> GoBookNow Checkout
         -> Backend tạo/đọc Payment và tạo PaymentAttempt
         -> Tạo mã chuyển khoản riêng + QR data
         -> Frontend hiển thị QR, tài khoản, amount, nội dung
         -> Khách quét QR bằng app ngân hàng
         -> Tiền vào tài khoản đã liên kết SePay
         -> SePay Bank Transaction Webhook
         -> Backend xác thực + deduplicate + lưu giao dịch
         -> Matching reference / account / amount
              |-- Hợp lệ, Booking còn HELD -> Atomic confirmation -> Ticket
              `-- Muộn/sai/thiếu/thừa -> Unmatched / cần đối soát
```

### 3.3. Thành phần kiến trúc đề xuất

  -------------------------------------------------------------------------
  Thành phần                            Trách nhiệm
  ------------------------------------- -----------------------------------
  `PaymentService`                      Điều phối Payment và PaymentAttempt

  `SePayHostedCheckoutAdapter`          Xử lý attempt Hosted Checkout cũ

  `SePayBankQrAdapter`                  Sinh mã chuyển khoản và QR

  `BankWebhookController`               Nhận Bank Transaction Webhook

  `PaymentProviderTransactionService`   Lưu provider transaction, chống
                                        trùng

  `PaymentMatchingService`              Đối soát reference, account, amount

  `PaymentConfirmationService`          Atomic xác nhận
                                        Payment/Booking/Reservation

  `BookingExpirationService`            Hết hạn hold theo quy tắc hiện tại

  `RefundService`                       Tính và quản lý Refund

  `ReconciliationJob`                   Đối chiếu giao dịch SePay với DB
  -------------------------------------------------------------------------

Tên class trên là đề xuất, không mặc định đã tồn tại trong code.

## 4. Quyết định cần chốt trước khi triển khai

  -----------------------------------------------------------------------------------
  ID             Quyết định       Đề xuất ban đầu       Trạng thái     Ghi chú
  -------------- ---------------- --------------------- -------------- --------------
  D-01           Tài khoản nhận   Một tài khoản trung   \[!\]          
                 tiền             tâm nếu phù hợp mô                   
                                  hình kinh doanh và                   
                                  điều kiện ngân                       
                                  hàng/SePay                           

  D-02           Ngân hàng/loại   Xác minh có nhận được \[!\]          
                 tài khoản        Bank Transaction                     
                                  Webhook cho loại QR                  
                                  dự kiến                              

  D-03           QR               VietQR động, có       \[ \]          
                                  amount và nội dung                   
                                  chuyển khoản                         

  D-04           Mã chuyển khoản  Duy nhất theo từng    \[ \]          
                                  PaymentAttempt                       

  D-05           Hạn QR           Dùng chung hạn        \[ \]          
                                  Booking/Reservation                  
                                  hiện tại                             

  D-06           Thiếu/thừa tiền  Không tự xác nhận;    \[ \]          
                                  lưu và đưa vào đối                   
                                  soát                                 

  D-07           Thanh toán muộn  Không hồi sinh        \[ \]          
                                  Booking; ghi nhận                    
                                  nghĩa vụ Refund/đối                  
                                  soát                                 

  D-08           Refund MVP       Chuyển khoản thủ công \[ \]          
                                  có audit                             

  D-09           Cutover          Feature flag cho      \[ \]          
                                  attempt mới, giữ IPN                 
                                  cũ cho attempt cũ                    

  D-10           Reconciliation   Đối soát định kỳ bằng \[ \]          
                                  API giao dịch phù hợp                
  -----------------------------------------------------------------------------------

### 4.1. Xác minh sản phẩm/tài khoản SePay

-   [ ] Xác minh tài khoản ngân hàng nhận tiền đã liên kết SePay.
-   [ ] Xác minh loại tài khoản và loại QR có hỗ trợ Bank Transaction
    Webhook.
-   [ ] Phân biệt rõ Bank Transaction Webhook với Gateway IPN.
-   [ ] Xác minh cơ chế auth thực tế: HMAC-SHA256, API Key hoặc cấu hình
    khác.
-   [ ] Xác minh payload, kiểu dữ liệu transaction ID, reference và nội
    dung chuyển khoản.
-   [ ] Xác minh retry, timeout và response ACK.
-   [ ] Kiểm thử trên môi trường test/sandbox.
-   [ ] Không commit secret hoặc thông tin nhạy cảm.

## 5. Tác động tới các domain

### 5.1. Payment

**Định hướng:** giữ `Payment` là nghĩa vụ thanh toán gắn với Booking;
không tạo Payment mới chỉ vì thay phương thức.

-   [ ] Audit quan hệ Payment--Booking.
-   [ ] Audit trạng thái Payment và invariant hiện có.
-   [ ] Xác nhận amount dùng kiểu số nguyên phù hợp VND, không dùng
    floating point.
-   [ ] Đảm bảo tổng Refund SUCCESS không vượt Payment amount.
-   [ ] Giữ snapshot gross/discount/commission/vendor amount nếu hiện
    có.

### 5.2. PaymentAttempt

Đây là domain chịu tác động lớn nhất. Dữ liệu cần có hoặc được biểu diễn
tương đương:

  Dữ liệu                 Mục đích
  ----------------------- ---------------------------------------------
  `provider`              `SEPAY`
  `method`                Phân biệt `HOSTED_CHECKOUT` và `BANK_QR`
  `merchantReference`     Mã chuyển khoản riêng của attempt
  `amount` / `currency`   Số tiền phải nhận tại thời điểm tạo attempt
  `expiresAt`             Hạn thanh toán
  Bank account snapshot   Tài khoản nhận tại thời điểm tạo QR
  QR data/URL             Dữ liệu dựng QR nếu cần lưu
  `metadata`              Dữ liệu bổ sung, không chứa secret

-   [ ] Đọc schema hiện tại trước khi thêm field.
-   [ ] Tái sử dụng `merchantReference` nếu đúng ý nghĩa; tránh field
    trùng.
-   [ ] Mỗi attempt mới có mã khác attempt cũ.
-   [ ] Không tái sử dụng mã của attempt hết hạn.
-   [ ] Không lưu API key/HMAC secret trong metadata.

### 5.3. Bank transaction từ SePay

Cần có nơi lưu giao dịch provider trước khi xử lý nghiệp vụ. Có thể mở
rộng webhook/log hiện tại hoặc tạo bảng riêng sau khi audit schema.

Các dữ liệu cần xem xét:

-   [ ] Provider và provider transaction ID (chuỗi opaque, UNIQUE).
-   [ ] Tài khoản nhận/sub-account.
-   [ ] Chiều giao dịch (tiền vào/ra).
-   [ ] Số tiền thực nhận.
-   [ ] Nội dung chuyển khoản gốc và mã giao dịch ngân hàng.
-   [ ] Thời điểm giao dịch.
-   [ ] PaymentAttempt được match (nullable).
-   [ ] Trạng thái matching.
-   [ ] Payload gốc đã được lọc dữ liệu nhạy cảm.
-   [ ] Thời điểm nhận webhook và trạng thái xử lý.

Trạng thái matching gợi ý: `RECEIVED`, `MATCHED`, `UNMATCHED`,
`AMOUNT_MISMATCH`, `WRONG_DIRECTION`, `WRONG_ACCOUNT`, `LATE_PAYMENT`,
`MANUAL_REVIEW`. Chỉ tạo enum sau khi đối chiếu convention hiện tại.

### 5.4. Booking và Reservation

-   [ ] Giữ state machine hiện tại.
-   [ ] Chỉ xác nhận khi PaymentAttempt hợp lệ và Booking/Reservation
    còn hiệu lực.
-   [ ] Kiểm tra hạn bằng thời gian backend/DB, không tin đồng hồ
    client.
-   [ ] Xử lý webhook và expiration cạnh tranh bằng
    transaction/locking/recheck.
-   [ ] Không trừ capacity lần hai nếu Reservation đã giữ capacity.
-   [ ] Không phát hành Ticket khi Booking chưa CONFIRMED.
-   [ ] Giao dịch muộn phải được lưu nhưng không hồi sinh Booking.
-   [ ] Đảm bảo slot đã được cấp cho Booking khác không bị xác nhận
    trùng.

### 5.5. Refund

-   [ ] Giữ cách tính theo từng BookingItem và cancellation policy
    snapshot hiện tại.
-   [ ] Giữ FULL/PARTIAL nếu mô hình hiện tại đang dùng.
-   [ ] Tách duyệt Refund khỏi xác nhận tiền đã thực sự được hoàn.
-   [ ] Refund SUCCESS cần bằng chứng chuyển tiền/đối soát.
-   [ ] Lưu người duyệt, người thực hiện, thời gian và mã tham chiếu.
-   [ ] Tổng Refund SUCCESS không vượt Payment amount.
-   [ ] Không giả định Bank Transaction Webhook là API chuyển tiền ra.

### 5.6. Commission và Vendor

-   [ ] Giữ snapshot `gross`, `discount`, `platform_fee`,
    `vendor_amount` nếu có.
-   [ ] Không tính lại commission lịch sử theo tỷ lệ hiện tại.
-   [ ] Chốt tiền vào tài khoản nền tảng hay tài khoản riêng Vendor.
-   [ ] Xác định khoản phải trả Vendor và điều chỉnh khi Refund.
-   [ ] Không triển khai payout tự động nếu chưa xác minh API/chính
    sách.

## 6. Lộ trình triển khai

> Chỉ chuyển giai đoạn khi đạt Definition of Done (DoD) và có bằng
> chứng. Thêm người phụ trách, ngày và link commit/test report trong
> bảng.

### Giai đoạn 0 --- Audit repository và đóng băng baseline

**Mục tiêu:** hiểu chính xác code hiện tại trước khi thiết kế migration.

  ID     Công việc                                   Trạng thái   Người phụ trách   Bằng chứng
  ------ ------------------------------------------- ------------ ----------------- ------------
  0.1    Xác định branch, commit và working tree     \[ \]                          
  0.2    Đọc Prisma schema/migrations Payment        \[ \]                          
  0.3    Đọc Booking, Reservation, Refund, Ticket    \[ \]                          
  0.4    Đọc SePay controller/service/adapter        \[ \]                          
  0.5    Đọc IPN authentication và handler           \[ \]                          
  0.6    Đọc confirmation/idempotency/locking        \[ \]                          
  0.7    Đọc hold, expiration và capacity release    \[ \]                          
  0.8    Đọc Refund calculation và Admin workflow    \[ \]                          
  0.9    Đọc checkout, payment result và polling     \[ \]                          
  0.10   Chạy và ghi baseline unit/integration/E2E   \[ \]                          
  0.11   Vẽ sequence diagram thực tế và invariant    \[ \]                          
  0.12   Chốt quyết định D-01 đến D-10               \[ \]                          

**DoD Giai đoạn 0**

-   [ ] Có danh sách file/module thực tế cần sửa.
-   [ ] Có sơ đồ Hosted Checkout hiện tại.
-   [ ] Có danh sách enum, field, index và unique constraint.
-   [ ] Có kết quả test baseline (không ghi test chưa chạy).
-   [ ] Xác định cách xử lý duplicate webhook, late payment và
    expiration race.
-   [ ] Không thay đổi code/schema trong giai đoạn audit.

**Đầu ra đề xuất:** `docs/payments/SEPAY_BANK_QR_AUDIT.md`.

### Giai đoạn 1 --- Domain design và migration additive

  ID    Công việc                                   Trạng thái   Người phụ trách   Bằng chứng
  ----- ------------------------------------------- ------------ ----------------- ------------
  1.1   Chốt PaymentAttempt cho hai method          \[ \]                          
  1.2   Chốt mã chuyển khoản và bank snapshot       \[ \]                          
  1.3   Chốt bảng lưu provider transaction          \[ \]                          
  1.4   Unique constraint provider transaction ID   \[ \]                          
  1.5   Index phục vụ matching/reconciliation       \[ \]                          
  1.6   Viết migration additive                     \[ \]                          
  1.7   Test migration trên DB có dữ liệu           \[ \]                          
  1.8   Kiểm tra forward recovery/rollback plan     \[ \]                          
  1.9   Cập nhật DTO, validation và API contract    \[ \]                          

**DoD**

-   [ ] Migration không xóa/đổi nghĩa Hosted Checkout cũ.
-   [ ] Attempt cũ vẫn đọc được.
-   [ ] Unique constraint ngăn provider transaction trùng.
-   [ ] Có test schema/migration.
-   [ ] Không lưu secret trong metadata/log.

### Giai đoạn 2 --- Backend Bank QR và Webhook

  ID     Công việc                                         Trạng thái   Người phụ trách   Bằng chứng
  ------ ------------------------------------------------- ------------ ----------------- ------------
  2.1    Tạo Bank QR adapter                               \[ \]                          
  2.2    Sinh mã chuyển khoản duy nhất/attempt             \[ \]                          
  2.3    Sinh QR động từ cấu hình tài khoản                \[ \]                          
  2.4    Snapshot amount/reference/account/expiresAt       \[ \]                          
  2.5    Tạo endpoint khởi tạo Bank QR                     \[ \]                          
  2.6    Tạo Bank Webhook Controller riêng                 \[ \]                          
  2.7    Xác thực webhook theo cấu hình thực tế            \[ \]                          
  2.8    Validate chiều giao dịch và tài khoản nhận        \[ \]                          
  2.9    Persist transaction trước ACK                     \[ \]                          
  2.10   Deduplicate bằng unique provider transaction ID   \[ \]                          
  2.11   Matching theo reference và amount                 \[ \]                          
  2.12   Xử lý thiếu/thừa tiền và unmatched                \[ \]                          
  2.13   Tái sử dụng confirmation service an toàn          \[ \]                          
  2.14   Xử lý duplicate/concurrent webhook                \[ \]                          
  2.15   Xử lý late payment/expiration race                \[ \]                          
  2.16   Logging có redaction                              \[ \]                          
  2.17   Unit/integration tests                            \[ \]                          

**DoD**

-   [ ] Webhook hợp lệ xác nhận Payment đúng một lần.
-   [ ] Webhook sai auth không thay đổi trạng thái tài chính.
-   [ ] Webhook lặp không phát hành Ticket trùng.
-   [ ] Sai reference/amount/account/direction không auto-confirm.
-   [ ] Late payment không hồi sinh Booking.
-   [ ] ACK đúng hợp đồng SePay sau khi lưu dữ liệu an toàn.
-   [ ] Có test concurrency và rollback transaction.

### Giai đoạn 3 --- Frontend QR Checkout

  ID     Công việc                             Trạng thái   Người phụ trách   Bằng chứng
  ------ ------------------------------------- ------------ ----------------- ------------
  3.1    Checkout gọi endpoint Bank QR         \[ \]                          
  3.2    Hiển thị QR và tài khoản nhận         \[ \]                          
  3.3    Hiển thị số tiền chính xác            \[ \]                          
  3.4    Hiển thị nội dung chuyển khoản        \[ \]                          
  3.5    Nút copy tài khoản/nội dung           \[ \]                          
  3.6    Countdown lấy từ expiresAt backend    \[ \]                          
  3.7    Polling payment status                \[ \]                          
  3.8    UI pending/success/expired            \[ \]                          
  3.9    Hướng dẫn late payment/sai nội dung   \[ \]                          
  3.10   Xử lý refresh/back/đóng tab           \[ \]                          
  3.11   Responsive/accessibility tests        \[ \]                          

**DoD**

-   [ ] Bank QR không redirect Hosted Checkout.
-   [ ] Không có trạng thái thành công giả từ client.
-   [ ] Refresh không tạo attempt mới ngoài ý muốn.
-   [ ] Countdown không phụ thuộc đồng hồ client.
-   [ ] UI phân biệt pending/success/expired/cần hỗ trợ.
-   [ ] E2E xác minh amount/reference hiển thị đúng.

### Giai đoạn 4 --- Refund và Admin reconciliation

  ID     Công việc                                     Trạng thái   Người phụ trách   Bằng chứng
  ------ --------------------------------------------- ------------ ----------------- ------------
  4.1    Audit Refund và policy snapshot               \[ \]                          
  4.2    Tách duyệt Refund khỏi xác nhận chuyển tiền   \[ \]                          
  4.3    Ghi nhận hoàn tiền thủ công                   \[ \]                          
  4.4    Lưu mã tham chiếu/bằng chứng                  \[ \]                          
  4.5    Admin xem unmatched transaction               \[ \]                          
  4.6    Admin xem mismatch/late payment               \[ \]                          
  4.7    Xử lý match thủ công có kiểm soát             \[ \]                          
  4.8    Audit người duyệt/người thực hiện             \[ \]                          
  4.9    Chặn tổng Refund SUCCESS vượt Payment         \[ \]                          
  4.10   Test Refund full/partial và retry             \[ \]                          

**DoD**

-   [ ] Refund SUCCESS có bằng chứng tiền đã được hoàn.
-   [ ] Duyệt yêu cầu không tự động đồng nghĩa đã hoàn tiền.
-   [ ] Tổng Refund SUCCESS không vượt Payment amount.
-   [ ] Admin điều tra được unmatched và late payment.
-   [ ] Mọi thao tác thủ công có audit trail.

### Giai đoạn 5 --- Sandbox, reconciliation, rollout và rollback

  ID     Công việc                                      Trạng thái   Người phụ trách   Bằng chứng
  ------ ---------------------------------------------- ------------ ----------------- ------------
  5.1    Cấu hình SePay test/sandbox                    \[ \]                          
  5.2    Kiểm tra QR với ngân hàng phù hợp              \[ \]                          
  5.3    Kiểm tra webhook end-to-end                    \[ \]                          
  5.4    Kiểm tra timeout/retry/mất kết nối             \[ \]                          
  5.5    Xây dựng reconciliation job                    \[ \]                          
  5.6    Đối chiếu SePay với DB                         \[ \]                          
  5.7    Bật feature flag cho attempt mới               \[ \]                          
  5.8    Giữ IPN cũ cho Hosted Checkout cũ              \[ \]                          
  5.9    Theo dõi unmatched/duplicate/late/refund       \[ \]                          
  5.10   Chốt điều kiện ngừng tạo Hosted Checkout mới   \[ \]                          
  5.11   Diễn tập rollback                              \[ \]                          
  5.12   Cập nhật README/runbook/env docs               \[ \]                          

**DoD**

-   [ ] Sandbox E2E đạt.
-   [ ] Có reconciliation và báo cáo giao dịch chưa khớp.
-   [ ] Có monitoring/alert tối thiểu.
-   [ ] Hosted Checkout attempt cũ vẫn xử lý được.
-   [ ] Rollback plan đã diễn tập.
-   [ ] Có phê duyệt kỹ thuật và nghiệp vụ trước production.

## 7. API contract đề xuất

> Endpoint dưới đây là đề xuất, không phải endpoint đã được xác minh.
> Giai đoạn 0 phải kiểm tra route hiện tại trước khi quyết định tạo mới
> hay mở rộng.

  --------------------------------------------------------------------------------------------
  Method                  Endpoint đề xuất                             Chức năng
  ----------------------- -------------------------------------------- -----------------------
  POST                    `/api/v1/payments/sepay/bank-qr`             Tạo attempt và trả dữ
                                                                       liệu QR

  GET                     Payment status endpoint hiện có              Frontend polling

  POST                    `/api/v1/webhooks/sepay/bank-transactions`   Nhận Bank Transaction
                                                                       Webhook

  POST                    `/api/v1/webhooks/sepay/ipn`                 Giữ IPN Hosted Checkout
                                                                       cũ
  --------------------------------------------------------------------------------------------

### Response minh họa

``` json
{
  "paymentId": "payment-id",
  "attemptId": "attempt-id",
  "method": "BANK_QR",
  "amount": 250000,
  "currency": "VND",
  "bankAccount": {
    "bankName": "BANK_NAME",
    "accountNumber": "ACCOUNT_NUMBER",
    "accountName": "ACCOUNT_NAME"
  },
  "transferContent": "GBKXXXXXXXX",
  "qrUrl": "QR_URL",
  "expiresAt": "2026-11-30T10:10:00Z"
}
```

`amount`, `transferContent`, `bankAccount`, `expiresAt` phải do backend
xác định từ dữ liệu tin cậy. Không nhận amount từ frontend làm nguồn sự
thật. Không trả secret cho client.

## 8. Quy tắc matching và xác nhận

Chỉ auto-confirm khi **tất cả** điều kiện đúng:

-   [ ] Webhook xác thực hợp lệ.
-   [ ] Giao dịch là tiền vào.
-   [ ] Tài khoản nhận đúng cấu hình.
-   [ ] Provider transaction ID chưa được xử lý.
-   [ ] Reference khớp chính xác một PaymentAttempt.
-   [ ] Amount thực nhận bằng chính xác amount phải thu.
-   [ ] Attempt đang ở trạng thái có thể thanh toán.
-   [ ] Booking đang chờ thanh toán.
-   [ ] Reservation còn HELD và chưa hết hạn.
-   [ ] Capacity/invariant nghiệp vụ vẫn hợp lệ.

Sau đó cập nhật trong transaction phù hợp:

``` text
PaymentAttempt -> SUCCEEDED
Payment        -> SUCCEEDED
Booking        -> CONFIRMED
Reservation    -> CONFIRMED
Ticket         -> ISSUE
```

Tên trạng thái phải đối chiếu enum thực tế, không tự giả định.

  -----------------------------------------------------------------------
  Tình huống                          Hành động
  ----------------------------------- -----------------------------------
  Reference + amount đúng, Booking    Auto-confirm nếu toàn bộ invariant
  còn hạn                             đúng

  Reference không tồn tại             Lưu UNMATCHED, Admin kiểm tra

  Thiếu tiền                          Không confirm, AMOUNT_MISMATCH

  Thừa tiền                           Không tự xử lý phần thừa; đối soát

  Giao dịch tiền ra                   Không xác nhận Payment

  Sai tài khoản                       Không auto-confirm

  Transaction ID đã nhận              Không xử lý lần hai

  Attempt hết hạn                     Ghi nhận LATE_PAYMENT, không hồi
                                      sinh Booking

  Booking đã được xác nhận bởi giao   Không xác nhận lần hai; đối soát
  dịch khác                           khoản dư

  Không thể lưu DB                    Không ACK thành công; xử lý theo
                                      retry contract
  -----------------------------------------------------------------------

## 9. Kế hoạch kiểm thử

### Unit tests

-   [ ] Sinh mã chuyển khoản duy nhất.
-   [ ] Sinh QR đúng amount/reference/account.
-   [ ] Validate payload và auth.
-   [ ] Matching đúng/sai reference.
-   [ ] Amount thiếu/thừa.
-   [ ] Sai account/direction.
-   [ ] Duplicate transaction ID.
-   [ ] Late payment.
-   [ ] Refund amount invariant.
-   [ ] Redaction secret/dữ liệu nhạy cảm.

### Integration tests

-   [ ] Tạo PaymentAttempt Bank QR.
-   [ ] Persist provider transaction.
-   [ ] Webhook hợp lệ xác nhận Payment/Booking.
-   [ ] Webhook lặp không tạo Ticket trùng.
-   [ ] Hai webhook đồng thời chỉ xác nhận một lần.
-   [ ] Webhook cạnh tranh Booking expiration.
-   [ ] Rollback khi một bước xác nhận lỗi.
-   [ ] Refund full/partial và thao tác lặp.
-   [ ] Legacy IPN vẫn xử lý attempt Hosted Checkout cũ.

### E2E tests

-   [ ] Customer tạo Booking Hold.
-   [ ] Customer mở checkout và nhìn thấy QR.
-   [ ] Synthetic webhook được gửi đến backend thật trong môi trường
    test.
-   [ ] UI polling chuyển trạng thái thành công.
-   [ ] Ticket được phát hành đúng một lần.
-   [ ] Client giả mạo success không thể xác nhận Booking.
-   [ ] Booking hết hạn trước khi webhook đến.
-   [ ] Refresh vẫn hiển thị đúng attempt.
-   [ ] Mobile hiển thị đầy đủ QR và nội dung chuyển khoản.

**Quy tắc:** không dùng giao dịch production trong CI; dùng
fixture/mock/sandbox; không commit secret hoặc QR có thông tin nhạy cảm;
test phải dùng DB/Redis cô lập.

## 10. Rollout và rollback

### Rollout

1.  Deploy migration additive.
2.  Deploy backend hỗ trợ cả Hosted Checkout và Bank QR.
3.  Deploy Bank Webhook receiver.
4.  Kiểm tra health, logs và cấu hình secrets.
5.  Bật feature flag cho nhóm nội bộ.
6.  Kiểm tra sandbox end-to-end.
7.  Mở rộng có kiểm soát.
8.  Tiếp tục xử lý Hosted Checkout attempt cũ bằng IPN cũ.
9.  Chỉ ngừng tạo attempt Hosted Checkout mới khi đã đánh giá các luồng
    phụ thuộc.
10. Theo dõi reconciliation và Refund sau cutover.

### Rollback

-   [ ] Tắt feature flag tạo Bank QR attempt mới.
-   [ ] Không xóa Bank QR attempt/provider transaction đã tạo.
-   [ ] Giữ Bank Webhook receiver để xử lý tiền khách đã chuyển.
-   [ ] Giữ Hosted Checkout IPN cho attempt cũ.
-   [ ] Chỉ bật lại Hosted Checkout cho attempt mới nếu legacy vẫn an
    toàn.
-   [ ] Tiếp tục reconciliation Bank QR pending/unmatched.
-   [ ] Đối soát khoản tiền đã vào tài khoản trước khi đóng incident.
-   [ ] Ghi nguyên nhân, ảnh hưởng và biện pháp khắc phục.

**Không rollback bằng cách xóa migration hoặc xóa dữ liệu giao dịch.**
Rollback ứng dụng phải giữ khả năng đọc/xử lý mọi attempt đã tạo.

### Điều kiện ngừng Hosted Checkout legacy

-   [ ] Không còn attempt Hosted Checkout có thể nhận thanh toán, hoặc
    đã có quy trình được phê duyệt.
-   [ ] Không còn IPN legacy cần xử lý.
-   [ ] Đã đối soát các khoản tiền trong giai đoạn chuyển tiếp.
-   [ ] Có phê duyệt kỹ thuật và nghiệp vụ.
-   [ ] Có kế hoạch lưu trữ audit và cleanup riêng.

## 11. Monitoring và vận hành

  Chỉ số                       Ý nghĩa
  ---------------------------- ------------------------------
  Bank webhook received        Số webhook nhận được
  Authentication failures      Webhook xác thực thất bại
  Duplicate transactions       Giao dịch lặp
  Matched transactions         Giao dịch khớp tự động
  Unmatched transactions       Giao dịch chưa khớp
  Amount mismatch              Thiếu/thừa tiền
  Late payments                Giao dịch đến sau hạn
  Confirmation failures        Lỗi xác nhận Payment/Booking
  Reconciliation differences   Sai lệch giữa SePay và DB
  Refund pending/failed        Refund cần xử lý

-   [ ] Cảnh báo webhook lỗi tăng bất thường.
-   [ ] Cảnh báo unmatched tồn đọng.
-   [ ] Cảnh báo reconciliation chênh lệch.
-   [ ] Log correlation giữa transaction, attempt, payment và booking.
-   [ ] Không log secret hoặc thông tin ngân hàng không cần thiết.
-   [ ] Có runbook webhook downtime.
-   [ ] Có người phụ trách đối soát và Refund.

## 12. Theo dõi tiến độ tổng hợp

  ----------------------------------------------------------------------------
  Giai đoạn        Trạng thái  Bắt đầu     Kết thúc    Người phụ   Link bằng
                                                       trách       chứng
  ---------------- ----------- ----------- ----------- ----------- -----------
  0\. Audit        \[ \]                                           
  repository                                                       

  1\. Domain &     \[ \]                                           
  migration                                                        

  2\. Backend Bank \[ \]                                           
  QR/Webhook                                                       

  3\. Frontend QR  \[ \]                                           
  Checkout                                                         

  4\. Refund &     \[ \]                                           
  Admin                                                            
  reconciliation                                                   

  5\. Sandbox &    \[ \]                                           
  rollout                                                          
  ----------------------------------------------------------------------------

### Blocker / vấn đề đang mở

  -----------------------------------------------------------------------
  Ngày        Vấn đề      Ảnh hưởng   Người xử lý Trạng thái  Cách giải
                                                              quyết
  ----------- ----------- ----------- ----------- ----------- -----------
                                                              

  -----------------------------------------------------------------------

### Nhật ký cập nhật

  Ngày         Người cập nhật   Nội dung thay đổi           Commit/PR/Test report
  ------------ ---------------- --------------------------- -----------------------
  2026-11-30                    Khởi tạo kế hoạch Bank QR   

## 13. Cấu trúc tài liệu đề xuất trong repository

``` text
docs/
└── payments/
    ├── SEPAY_BANK_QR_MIGRATION.md
    ├── SEPAY_BANK_QR_AUDIT.md
    ├── SEPAY_BANK_QR_API.md
    ├── SEPAY_BANK_QR_RUNBOOK.md
    └── decisions/
        └── ADR-XXX-sepay-bank-qr.md
```

Nếu repository đã có cấu trúc docs/tài liệu payment tương đương, hãy
tuân theo cấu trúc hiện có để tránh tạo tài liệu trùng.

## 14. Prompt khởi động Codex --- chỉ thực hiện Giai đoạn 0

``` text
Bạn đang làm việc trên dự án GoBookNow.

Mục tiêu dài hạn: chuyển SePay từ Hosted Checkout sang Bank QR
(VietQR động) + SePay Bank Transaction Webhook để khách thanh toán
ngay trên GoBookNow.

Lần này CHỈ thực hiện GIAI ĐOẠN 0 — AUDIT REPOSITORY.
Không sửa code, không tạo migration, không thay đổi schema, không push,
không merge và không deploy.

Đọc docs/payments/SEPAY_BANK_QR_MIGRATION.md và tạo báo cáo:
docs/payments/SEPAY_BANK_QR_AUDIT.md

Kiểm tra:
1. Prisma schema/migrations: Payment, PaymentAttempt, Booking,
   Reservation, Refund, Ticket, webhook/provider transaction.
2. Hosted Checkout initiation, signed formFields, paymentUrl,
   IPN authentication và handler.
3. Payment confirmation, idempotency, transaction/locking.
4. Booking Hold, expiration, capacity release và late payment.
5. Refund calculation, approval, processing và commission snapshot.
6. Frontend checkout, payment result, polling, Admin transactions.
7. Unit/integration/E2E tests và cách chạy.

Báo cáo phải ghi:
- File path và symbol/class/function thực tế.
- Luồng hiện tại theo từng bước.
- Quan hệ schema, enum, field, unique/index và invariant.
- Test baseline đã chạy và kết quả; không tuyên bố test chưa chạy.
- Thành phần có thể tái sử dụng.
- Thành phần cần thay đổi để hỗ trợ BANK_QR.
- Rủi ro duplicate webhook, concurrent confirmation,
  expiration race, late payment, unmatched và Refund.
- Quyết định còn thiếu, nhất là tài khoản trung tâm hay tài khoản Vendor.
- Danh sách file dự kiến thay đổi theo từng giai đoạn.

Phân biệt rõ:
A. Đã xác minh từ code.
B. Suy luận từ kiến trúc.
C. Chưa xác minh/cần quyết định.

Không tự giả định enum, endpoint, field hoặc trạng thái.
Không tạo code trong giai đoạn audit.
Kết thúc bằng checklist DoD Giai đoạn 0 và đề xuất bước tiếp theo.
```

## 15. Tiêu chí hoàn thành toàn bộ

-   [ ] Customer thanh toán bằng QR ngay trên GoBookNow.
-   [ ] Backend xác thực và đối soát giao dịch SePay.
-   [ ] Duplicate/concurrent webhook không gây double confirmation.
-   [ ] Expiration và late payment được xử lý đúng.
-   [ ] Ticket chỉ phát hành sau xác nhận hợp lệ.
-   [ ] Refund có audit trail và không vượt Payment amount.
-   [ ] Admin xử lý được unmatched/mismatch/late payment.
-   [ ] Có reconciliation và quy trình vận hành.
-   [ ] Hosted Checkout cũ không hỏng trong giai đoạn chuyển tiếp.
-   [ ] Unit, integration, E2E tests đạt.
-   [ ] Secrets/logs/permissions/webhook security được kiểm tra.
-   [ ] Có rollout/rollback plan và đã diễn tập.
-   [ ] API docs, runbook và README được cập nhật.

**Trạng thái tổng thể:** \[ \] Chưa bắt đầu · \[ \] Đang triển khai · \[
\] Bị chặn · \[ \] Hoàn thành

**Bước tiếp theo:** Hoàn thành Giai đoạn 0 và chốt D-01 (tài khoản nhận
tiền) trước khi bắt đầu migration.

## 16. Tiến độ theo module

Cập nhật 2026-12-01 bởi Codex. Bằng chứng kỹ thuật và lệnh baseline được ghi trong [báo cáo audit M00](SEPAY_BANK_QR_AUDIT.md).

| Module | Trạng thái | Branch / bằng chứng |
| --- | --- | --- |
| M00 Audit repository | [x] | Bắt đầu và hoàn thành 2026-11-30, `feat/sepay-bank-qr-m00-audit`, commit `9f36ee908038cb1083e89283bc2fe8500666e058`. [PR #50](https://github.com/SyxThan/GoBookNow/pull/50) đã merge vào `feat/sepay-bank-qr` tại `b3e50b20789351bff3da15a11434cd038849d705`. Module CI PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46353303714), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46353303759)). CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46353783394), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46353783410)). |
| M01 Domain và additive migration | [x] | Bắt đầu và hoàn thành 2026-11-30, `feat/sepay-bank-qr-m01-domain-migration`, commit `5c4294d34b819399745827a2c35d0bdddec729bb`. [PR #51](https://github.com/SyxThan/GoBookNow/pull/51) đã merge vào `feat/sepay-bank-qr` tại `efda0a1dba60d8980c89cadb3a96280c44e84568`. Module CI PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46355821402), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46355821308)). CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46356271634), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46356271612)). |
| M02 Backend Bank QR và PaymentAttempt | [x] | Bắt đầu và hoàn thành 2026-11-30, `feat/sepay-bank-qr-m02-bank-qr-backend`, commit `a1c7ca03c6a2c9e7112c60688a94623c3c7a8e4e`. [PR #52](https://github.com/SyxThan/GoBookNow/pull/52) đã merge vào `feat/sepay-bank-qr` tại `ade9968f9d474f842bf7f6b87a261bbb2b644b76`. Module CI PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46358438507), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46358438462)). CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46358949182), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46358949123)). |
| M03 Bank Transaction Webhook | [x] | Hoàn thành 2026-11-30. Commit `111fc23944a4763b815537c91463ccc9cdd87c30`, [PR #53](https://github.com/SyxThan/GoBookNow/pull/53), merge `444e355594f64b75f589239f581d22d5d7c66995`. CI module PASS và CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46378822592), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46378822529)). |
| M04 Matching và confirmation | [x] | Hoàn thành 2026-11-30. Commit `e2ba026488545696a024b436364874ef0ab0ca48`, [PR #54](https://github.com/SyxThan/GoBookNow/pull/54), merge `1127ee9254addc4a4511d146168ee02a24c85f3c`. CI module PASS, CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46382147078), [browser E2E](https://github.com/SyxThan/GoBookNow/actions/runs/46382147141)). |
| M05 Frontend QR checkout | [x] | Commit `9197cce`, visual fix `a489b5b`, [PR #55](https://github.com/SyxThan/GoBookNow/pull/55), merge `27b04bba662d297245dfbb5195c217cafc852feb`. CI module và tích hợp PASS ([Quality](https://github.com/SyxThan/GoBookNow/actions/runs/46432583406), [journeys](https://github.com/SyxThan/GoBookNow/actions/runs/46432583333), [visual](https://github.com/SyxThan/GoBookNow/actions/runs/46432583221)). |
| M06 Refund và Admin | [x] | Hoàn thành 2026-12-01, `feat/sepay-bank-qr-m06-refund-admin`; commits `14a3287`, `f54f277`, `187534e`. [PR #56](https://github.com/SyxThan/GoBookNow/pull/56), merge `3bde031495fdbcd3f3d7cd029b524a6354aa9ed9`. Module CI PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46489400217), [journeys](https://github.com/SyxThan/GoBookNow/actions/runs/46489400353), [visual](https://github.com/SyxThan/GoBookNow/actions/runs/46489400340)). CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46491067373), [journeys](https://github.com/SyxThan/GoBookNow/actions/runs/46491067291), [visual](https://github.com/SyxThan/GoBookNow/actions/runs/46491067375)). |
| M07 Reconciliation, monitoring và rollout | [!] | M07a hoàn thành và CI tích hợp PASS; M07b bị chặn do Test Mode chưa có quyền đọc API v2. |
| M07a Recovery nội bộ, monitor và runbook | [x] | Hoàn thành 2026-12-01. Branch `feat/sepay-bank-qr-m07-reconciliation-rollout`, HEAD `96bc15f882e93325f399fb9b19c746dba2a7c1ac`. [PR #57](https://github.com/SyxThan/GoBookNow/pull/57), merge `9feacd1567e56ad104c2f26cebfdc238b210c947`. CI module PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46588248299), [journeys](https://github.com/SyxThan/GoBookNow/actions/runs/46588248372), [visual](https://github.com/SyxThan/GoBookNow/actions/runs/46588248373)). CI tích hợp PASS ([Quality/PostgreSQL](https://github.com/SyxThan/GoBookNow/actions/runs/46589602082), [journeys](https://github.com/SyxThan/GoBookNow/actions/runs/46589602261), [visual](https://github.com/SyxThan/GoBookNow/actions/runs/46589602140)). |
| M07b Đối chiếu giao dịch provider | [!] | Test Mode chưa được cấp quyền đọc Bank Transaction API v2; chưa có client đối soát provider hoặc bằng chứng phát hiện webhook chưa tới. |
| M08 Final verification và bàn giao | [!] | Chờ M07b và kiểm chứng HTTPS Test Mode, retry/ACK, collector/alert cùng diễn tập rollout–rollback trên staging. |

### Checklist audit M00

- [x] 0.1–0.9 đọc và đối chiếu Git, schema, hold/expiration, Payment/IPN, refund và frontend.
- [x] 0.10 baseline local với PostgreSQL/Redis riêng. Đạt 480 unit, 110 integration, 290 HTTP E2E, 16 browser journeys và 2 test proxy. Build, lint, typecheck và secret scan đạt. Xem lệnh và lần chạy lại trong báo cáo M00.
- [x] 0.11 sơ đồ Hosted Checkout và invariant được ghi trong audit.
- [~] 0.12 quyết định có ảnh hưởng thiết kế đã ghi bên dưới. Cấu hình mã thanh toán, vận hành sandbox và API đối soát cần xác minh trong module liên quan.
- [x] Commit, push, PR và CI module đạt. PR đã merge và CI tích hợp đạt.

### Quyết định và blocker M00

- [x] D-01 người dùng xác nhận một tài khoản GoBookNow cho MVP ngày 2026-11-30. Tài khoản riêng theo Vendor ngoài phạm vi MVP.
- [x] D-02/D-03 người dùng xác nhận dùng tài khoản chính TPBank và Bank Webhook HMAC-SHA256 trong Test Mode ngày 2026-11-30. Tài liệu SePay xác nhận TPBank hỗ trợ tiền vào tài khoản chính. [Ma trận tài khoản SePay](https://developer.sepay.vn/vi/sepay-webhooks/tai-khoan-ngan-hang)
- [x] D-04 người dùng chọn prefix `GBQ`, hậu tố 20 ký tự chữ/số và nhận cả giao dịch thiếu mã để đối soát. Backend tạo 20 ký tự hex viết hoa. Xác minh cấu hình và sự kiện Test Mode trong M03/M08.
- [!] Vận hành webhook: xác minh phạm vi tài khoản, retry non-2xx và ACK bằng sự kiện Test Mode. Contract công bố cho phép thử HTTP 201 với `success:true` và HMAC trên raw body.
- [x] D-08 người dùng xác nhận hoàn thủ công có audit ngày 2026-11-30. Tách bước duyệt và ghi bằng chứng chuyển tiền. Khoản đến muộn hoặc chưa phân bổ cần đối soát trước khi hoàn và áp giới hạn theo số thực nhận.
- [!] D-10 ngày 2026-12-01 người dùng xác nhận Test Mode chưa được cấp quyền đọc API giao dịch v2. Đối chiếu SePay thực tế và phát hiện webhook bị bỏ lỡ bị chặn tới khi có quyền; phần job nội bộ, logging, monitoring và runbook có thể làm độc lập. ID webhook và ID v2 có định dạng khác, việc đối chiếu dùng dữ kiện ngân hàng khi đủ phân biệt.
- Branch tích hợp có tên `feat/sepay-bank-qr`. Branch module dùng dạng `feat/sepay-bank-qr-mNN-…` vì giới hạn namespace của Git. M00 bổ sung trigger cho Quality/PostgreSQL integration và ba portal E2E. Visual CI riêng của frontend thất bại ở khởi động Next trên Windows tại baseline và được theo dõi để xác minh phần UI ở M05/M08. [Run visual baseline](https://github.com/SyxThan/GoBookNow/actions/runs/40371612576)

### Nhật ký module

| Ngày | Người cập nhật | Tiến độ |
| --- | --- | --- |
| 2026-11-30 | Codex | Đọc tài liệu gốc, tạo worktree riêng, xác minh baseline qua A–E, ghi rủi ro và cổng nghiệp vụ. |
| 2026-11-30 | Người dùng | Chốt một tài khoản chính TPBank cho GoBookNow, HMAC-SHA256 trong Test Mode và Refund thủ công có audit. |
| 2026-11-30 | Codex | Đóng M00 sau PR #50 và CI tích hợp. Ghi các yêu cầu từ Architecture/Security/QA review trong audit. |
| 2026-11-30 | Codex | Bắt đầu M01 với migration additive và test upgrade trên attempt Hosted Checkout đã tồn tại. |
| 2026-11-30 | Codex | Đóng M01 sau khi PR #51 và CI tích hợp đạt. Contract API đã được thêm, runtime thuộc M02/M03. |
| 2026-11-30 | Codex | Bắt đầu M02. Adapter tài khoản chính TPBank và các test dùng fixture. Feature flag tạo QR mặc định tắt. |
| 2026-11-30 | Người dùng | Chốt quy tắc mã thanh toán GBQ và tiếp nhận giao dịch cả khi thiếu mã. |
| 2026-11-30 | Codex | Đóng M02 sau khi PR #52 và CI tích hợp đạt. Giữ flag tạo QR tắt mặc định. |
| 2026-11-30 | Codex | Bắt đầu M03 với route HMAC riêng, ledger trước ACK và kiểm thử replay/xung đột trên PostgreSQL. |

### Kế hoạch kỹ thuật M01

- Sửa `apps/backend/prisma/schema.prisma`, thêm một migration `20261130000000_sepay_bank_qr` và một bài kiểm thử upgrade PostgreSQL cô lập. Giữ migration lịch sử và giữ khóa giao dịch Gateway hiện có.
- Thêm `PaymentAttempt.method` có mặc định `HOSTED_CHECKOUT` trong DB, áp dụng cho hàng cũ và writer cũ. Bank QR dùng các trường amount/currency/reference/expiresAt hiện có và snapshot bank code, số tài khoản, tên tài khoản. DB kiểm tra snapshot và hạn bắt buộc cho Bank QR. Chỉ có cấu hình và snapshot cần thiết đi vào dữ liệu, không lưu mã bí mật. Với tài khoản chính, transfer content dùng merchant reference riêng của attempt.
- Thêm ledger Bank với định danh `(provider, providerTransactionId)` độc lập Gateway, amount VND, hướng, tài khoản, mã tham chiếu ngân hàng, mã thanh toán và nội dung đã lọc, thời gian giao dịch/nhận/xử lý, trạng thái và liên kết attempt tùy chọn. Hệ thống cho phép nhiều giao dịch đến từ một attempt để đối soát, nhưng một Payment chỉ có thể được một giao dịch Bank ghi nhận đã áp dụng. Tạo index cho dashboard và đối chiếu theo tài khoản, thời gian.
- [Contract Bank QR](SEPAY_BANK_QR_API.md) ghi rõ DTO, đơn vị, trường và validation theo module. M01 chuẩn bị schema và contract. Route, runtime DTO, method isolation và adapter được thêm ở entry point đang dùng trong M02/M03.
- Rủi ro chính gồm backfill nhầm method, ID trùng giữa hai sản phẩm, retrofit unique làm hỏng hàng cũ và lộ dữ liệu trong payload. Test một DB riêng trước và sau migration, chạy lại legacy suites, thử trùng Bank ID và cùng chuỗi ID ở Gateway, thử bỏ snapshot hoặc gắn giao dịch thành công lần hai. Rollback ứng dụng không xóa schema. Sau khi phát sinh Bank QR attempt, chỉ rollback về bản hỗ trợ hai phương thức và tắt tạo QR mới.

### Kiểm thử và review M01

- Kiểm tra `prisma validate`, `prisma migrate deploy`, `prisma migrate status` và `prisma migrate diff --exit-code --from-config-datasource --to-schema prisma/schema.prisma` trên PostgreSQL test sạch. Cả 24 migration được áp dụng, Prisma báo `No difference detected`.
- `pnpm --filter backend test:integration sepay-bank-qr-migration.int-spec.ts` đạt. Test dùng SQL migration lịch sử trên DB scratch, tạo dữ liệu trước khi nâng cấp, kiểm tra writer cũ và xác nhận không còn DB scratch sau khi kết thúc. Giao dịch tiền ra và liên kết Attempt–Payment khác nhau bị từ chối. Gateway và Bank có thể có cùng chuỗi ID, Bank ID vẫn unique trong ledger.
- Node 22 local: `pnpm test` 480/480, `pnpm --filter backend test:integration` 111/111, `pnpm --filter backend test:e2e` 290/290 và `pnpm test:e2e` 16/16. `pnpm lint`, backend `typecheck` và `build`, build ba portal qua `pnpm test:e2e:prepare`, Prettier trên test mới và kiểm tra secret đều đạt.
- Architecture review nêu hai ràng buộc trên, đã bổ sung CHECK và khóa ngoại ghép. Security review không có phát hiện Critical, High hoặc Medium cho M01. M02/M03/M06 cần tiếp tục kiểm soát quyền truy cập snapshot và lưu/log có lọc. M04 kiểm tra đúng method và chọn đúng giao dịch thắng dưới khóa chung.

### Kế hoạch kỹ thuật M02

- Thêm adapter QR và response DTO, nối `PaymentsService`, `PaymentsController` và `PaymentsModule`. POST và GET Bank QR dùng Booking UUID, quyền CUSTOMER và owner, response `private, no-store`. Tiếp tục dùng cùng Booking lock và một Payment hiện hữu, đồng hồ DB lấy sau khóa. GET chỉ đọc, POST dùng lại attempt hợp lệ, hết hạn theo sớm nhất giữa Booking và Reservation.
- Cấu hình `SEPAY_BANK_QR_ENABLED` tắt mặc định, account number/name từ env; dùng URL VietQR tài khoản chính TPBank với amount và reference trong snapshot. `GBQ` + 20 ký tự hex viết hoa tách reference Gateway. Xác minh cấu hình mã, retry và event Test Mode trước cutover.
- Tách method trong khởi tạo và xử lý Gateway. Từ chối tạo attempt song song khi method kia còn hiệu lực. Khi bật Bank QR, Hosted chỉ tiếp tục attempt cũ. Khi tắt Bank QR, GET vẫn khôi phục attempt đã tồn tại và Hosted không lấy nhầm attempt Bank. Gateway match và settlement kiểm tra lại `HOSTED_CHECKOUT` sau khóa.
- Kiểm thử owner/auth, DTO đầu vào, thời gian DB, amount/URL, cùng reference trên retry, snapshot sau đổi config, expiry, toggle và Gateway IPN cũ. Không có thay đổi schema trong M02. Giữ flag tắt khi receiver/matching chưa tích hợp và chưa diễn tập Bank Test Mode.

### Kiểm thử và review M02

- `pnpm --filter backend test:integration sepay-bank-qr.int-spec.ts` đạt 8/8 và full integration đạt 119/119. Các test dùng PostgreSQL/Redis cô lập và fixture synthetic. Test khóa Booking chờ qua expiry, hai method, tài khoản đổi sau khi tạo, attempt hết hạn giữ lịch sử và Gateway IPN đi sai phương thức.
- Lần thử integration trên DB local của M01 dừng an toàn trước khi test vì checksum byte LF/CRLF của worktree Windows. Áp cùng 24 migration trên DB test mới, giữ nguyên các migration đã commit.
- `pnpm --filter backend test` đạt 371/371. `pnpm --filter backend test:e2e` đạt 290/290 sau cập nhật fixture IPN cũ để thể hiện `HOSTED_CHECKOUT`. Lần đầu 5 case dùng fixture thiếu method không đi qua settlement. Backend lint, typecheck, build, Prettier và secret scan đạt.
- Review kiến trúc và bảo mật xác nhận quyền CUSTOMER/owner, `private, no-store`, thời gian sau khóa, snapshot và method isolation. Kiểm thử SePay Test Mode và vận hành nhận giao dịch thiếu mã vẫn thuộc M03/M08. Không bật feature flag trên môi trường khách hàng.

### Kế hoạch kỹ thuật M03

- Thêm `POST /api/v1/webhooks/sepay/bank-transactions` với raw JSON giới hạn 64 KiB, HMAC SHA256 theo timestamp và body gốc, cửa sổ 5 phút, secret riêng. Dùng throttling cho webhook và giữ route Gateway riêng. Thiếu cấu hình trả lỗi, không tạo dấu hiệu đã nhận tiền.
- Kiểm tra và chuẩn hóa ID/amount chính xác, tài khoản, chiều, giờ Việt Nam và reference. Chỉ giữ token thanh toán nhận diện được từ nội dung, mã/ngân hàng có giới hạn và fingerprint của dữ kiện đã chuẩn hóa. Không lưu headers, chữ ký, mô tả tùy ý hay body gốc. Giao dịch thiếu mã vẫn được tiếp nhận.
- Thêm migration additive cho fingerprint và hồ sơ xung đột replay. Insert ledger và dedup trong PostgreSQL; cùng ID nhưng dữ kiện đổi thì lưu hồ sơ đã lọc cạnh bản gốc để Admin đối soát. ACK `201 {"success":true}` sau khi commit. Giao dịch hợp lệ vào tài khoản phù hợp ở trạng thái `RECEIVED` cho M04. Các giao dịch khác vẫn có dấu vết đối soát.
- Test synthetic HTTP raw body, sai/stale HMAC, auth chéo, ID lớn, timestamp/amount, retry khi persist lỗi, retry xung đột, payload nhạy cảm và status financial giữ nguyên. Rollback giữ ledger và tắt cờ tạo QR. SePay Test Mode thực tế, retry non-2xx và ACK được kiểm chứng trước cutover.

### Kiểm thử và review M03

- Prisma validate, generate, deploy và status đạt trên PostgreSQL test sạch với 25 migration. Prisma schema diff không có khác biệt. Đã áp migration M03 lên DB test M02 có một ledger row synthetic và kiểm tra dữ liệu cũ còn nguyên, fingerprint mặc định null.
- `pnpm --filter backend test:integration sepay-bank-webhook.int-spec.ts` đạt 8/8 ở bản cuối. Test gồm HMAC trên raw bytes, ID lớn hơn giới hạn safe integer của JavaScript, JSON sai và Unicode, giới hạn media/body, dedup đồng thời, xung đột, rollback ghi DB và payment state giữ nguyên.
- Review bảo mật đã chỉ ra surrogate đơn và `paymentCode` Unicode có thể nở sau viết hoa. Đã từ chối cả hai ở biên HTTP, có regression signed request. Rate limit Bank và Gateway dùng bucket IP riêng; log chỉ giữ UUID ledger cùng metadata cho phép.
- Việc provider Test Mode thực sự gửi tới HTTPS, ký lại timestamp khi retry và nhận ACK vẫn cần bằng chứng trước cutover. Các bước kiểm thử local dùng dữ liệu mô phỏng, không liên hệ SePay.

M03 verification ngày 2026-11-30 đạt 434 unit, 127 integration và 290 HTTP E2E. Hai finding Unicode đã sửa và kiểm thử. SePay Test Mode qua HTTPS còn chờ xác minh trước cutover.

### Kế hoạch kỹ thuật M04

- Thêm dịch vụ matching Bank và xác nhận trên ledger đã lưu. Tái sử dụng phát hành Ticket trong transaction nếu có thể. Giữ webhook ingest bền vững trước bước xử lý, lỗi xác nhận cho phép retry cùng receipt.
- Khóa aggregate, Slot theo ID và Voucher trước khi lấy thời gian DB quyết định. Kiểm tra method, tài khoản snapshot, chiều, reference, amount, trạng thái Booking/Reservation, expiry, capacity và quota. Ghi ngoại lệ vào ledger để đối soát.
- Gateway và Bank chọn một giao dịch thắng dưới khóa Payment. Sửa Gateway từ chối ghi thành công cho attempt thứ hai khi Payment đã được giao dịch khác xác nhận.
- Test synthetic webhook xuyên luồng, duplicate/concurrent contenders, sai reference/account/amount, expiry và cấp chỗ lại, rollback khi phát hành vé lỗi, giữ Hosted IPN. Không thêm schema nếu domain hiện có đáp ứng. Rollback tắt tạo QR mới, giữ receiver và ledger.

M04 local verification ngày 2026-11-30 đạt backend unit 437/437, PostgreSQL integration 135/135 và HTTP E2E 290/290. Backend lint/typecheck/build, secret scan và diff check đạt. Security/Architecture review không còn finding nghiêm trọng. Test bao gồm Slot expiry race, hai kênh tranh xác nhận và rollback Ticket.

### Kế hoạch kỹ thuật M05

- Thêm typed API tạo/đọc Bank QR, nối cả checkout và booking tracking. Đọc attempt backend khi tải lại và tiếp tục đúng phương thức.
- Hiển thị QR, tài khoản, số tiền, nội dung cùng nút sao chép, countdown dựa serverTime và polling trạng thái Payment/Booking. Chỉ hiện thành công sau xác nhận backend.
- Giữ fallback Hosted khi cờ Bank QR tắt hoặc Hosted attempt còn hiệu lực. Kiểm thử refresh, false-return, hết hạn, mobile và accessibility theo thiết kế hiện hữu.
- Không thay đổi schema. Rollback UI giữ khả năng tiếp tục attempt Bank, backend tiếp tục nhận webhook. Kiểm thử browser synthetic, không chuyển tiền thật.

M05 local verification ngày 2026-11-30 đạt frontend unit 113/113 và targeted final 25/25, backend unit 437/437. Backend/frontend typecheck, lint và build ba portal đạt. Browser E2E đang xác minh bản cuối. Review đã bổ sung trạng thái hỗ trợ khi reload Booking quá hạn, retry đọc lại Booking và tín hiệu hỗ trợ chỉ cho đúng tài khoản. Chưa đánh dấu hoàn thành trước CI.

M05 browser verification đạt 16/16 legacy journey và Bank QR desktop 2/2 + mobile 2/2, gồm accessibility, QR snapshot, reload, signed webhook và late-support. Khởi động Windows có hai lần timeout trước test, rerun debug thành công. Visual CI chờ kiểm tra trên PR.

### Cổng CI M05 — lịch sử đã đóng

Commit implementation `9197cce8d82e482aa0470b376dd55bb6578bfd06`, [PR #55](https://github.com/SyxThan/GoBookNow/pull/55). Quality và PostgreSQL PASS, browser journeys PASS ([run](https://github.com/SyxThan/GoBookNow/actions/runs/46423133025)). Visual FAIL 72 ca ([run](https://github.com/SyxThan/GoBookNow/actions/runs/46423133226)), gồm khác biệt ảnh và heading/route lỗi ở nhiều trang ngoài thanh toán. Lỗi startup Windows đã được khắc phục, suite nay chạy tới assertions.

Tại thời điểm CI lỗi, M05 bị chặn và M06–M08 chưa bắt đầu. Blocker visual đã được đóng bằng bản sửa và kết quả CI bên dưới. SePay Test Mode qua HTTPS và quyền API đối soát vẫn cần xác minh trước cutover.

Visual CI repair ngày 2026-11-30 sửa fixture Booking/heading cũ, camera deterministic và thời gian cố định. Review 84 ảnh thay đổi, cập nhật baseline theo UI hiện hành, giữ tolerance 100 pixel và toàn bộ assertion/axe. Full compare local Windows đạt 184/184 sau cập nhật (không dùng update-snapshots ở lượt xác minh). Một lỗi ERR_NO_BUFFER_SPACE trước navigation ở lượt update đã được chạy lại và đạt.

Đóng M05 sau CI tích hợp đạt. Blocker visual phía trên đã được giải quyết bằng fixture và baseline đã review, full local compare 184/184.

### Kế hoạch kỹ thuật M06

- Migration additive thêm phê duyệt, bằng chứng chuyển khoản và actor cho Refund. Khoản Bank chưa phân bổ có nghĩa vụ hoàn riêng gắn ledger, giới hạn theo tiền nhận, khóa ledger và ngăn cùng khoản thu đi qua hai luồng hoàn.
- Admin xem giao dịch chưa khớp/sai số tiền/muộn, hồ sơ xung đột, match thủ công có lý do và đánh dấu xử lý có audit. Manual matching tái sử dụng các invariant M04 và khóa transaction; không khôi phục Booking hết hạn.
- Admin duyệt Refund rồi ghi nhận thực chuyển với reference/evidence. Phê duyệt giữ trạng thái pending, hoàn thành chỉ sau chứng từ. Audit ghi cùng transaction và giới hạn tổng hoàn dưới khóa Payment hoặc ledger nguồn.
- UI Admin có bảng lọc, chi tiết và thao tác có validation; API dùng ADMIN guard và dữ liệu tài khoản đã che. Test role/idempotency/cap/refund-match race/audit rollback và regression legacy. Rollback giữ schema và bằng chứng, tắt thao tác mới nếu cần; không có payout tự động.

### Kiểm thử và review M06 — 2026-12-01

- Backend `lint`, `typecheck`, `build` đạt; `pnpm --filter backend test` đạt 437/437. Full PostgreSQL `test:integration` đạt 147/147 trên DB test riêng, gồm 6 ca Admin Bank, 5 ca Admin Refund và 2 ca populated migration. HTTP `test:e2e` đạt 291/291 trên DB test khác.
- Migration 26 áp sạch và schema diff không khác biệt. Test populated upgrade giữ nguyên Refund lịch sử đã thành công, chặn ghi thành công mới thiếu bằng chứng. Không sửa migration lịch sử.
- Admin `lint`, `typecheck`, `build` đạt và `test` đạt 8/8. Đã thêm 20 ca visual/axe cho 5 trạng thái tài chính trên 4 viewport; kết quả browser và CI đang chờ.
- Review đã sửa hai finding: provider delivery xung đột phải chặn match/hoàn tiền, và reference chứa số tài khoản phải được che cả khi nằm trong chuỗi dài. Test xác nhận rollback request/approval/completion khi ghi audit lỗi, retry cùng chứng từ, cumulative cap và race match/refund dưới cùng khóa ledger. Review cuối chưa còn finding cao/nghiêm trọng.
- Branch `feat/sepay-bank-qr-m06-refund-admin`; commit/PR/CI sẽ ghi khi có kết quả. M06 vẫn `[~]` đến khi CI module và CI tích hợp đạt. Kiểm thử local dùng fixture synthetic, không có giao dịch thật.

M06 browser ngày 2026-12-01 đạt legacy journey 16/16, Bank QR 4/4 và Admin finance 2/2 trên desktop/mobile. Admin journey gửi webhook HMAC synthetic vào Nest thật, lọc/đọc giao dịch tài khoản đã che, tạo hoàn một phần, duyệt giữ PENDING, thử quyền CUSTOMER nhận 403, nhập chứng từ và kiểm tra SUCCEEDED cùng ba audit row trong PostgreSQL. Workflow E2E đã thêm suite Admin finance và artifacts riêng. Visual comparison đang chạy; chưa có kết quả CI cho M06.

Scoped visual/axe Admin đạt 68/68, thêm 20 baseline tài chính cho 5 trang trên 4 viewport; ảnh cũ thay đổi theo điều hướng tài chính và Attempt ID. Đã review ảnh tài khoản che, biểu mẫu duyệt và chứng từ, desktop/mobile không tràn nội dung. Full visual compare 204 ca và CI chờ kết quả. Typecheck frontend và typed lint backend bản cuối đạt. Secret scan đạt, không có runtime env hoặc dữ liệu tài khoản thật trong commit.

### Đóng M06 — 2026-12-01

Các trạng thái chờ CI trong nhật ký bên trên đã được đóng. PR #56 merge vào branch tích hợp tại `3bde031495fdbcd3f3d7cd029b524a6354aa9ed9`. Cả Quality, PostgreSQL, browser journeys và visual đạt ở module lẫn integration SHA. Visual CI tích hợp xác nhận 204/204 ca, không cập nhật snapshot trong lượt compare.

- [x] 4.1 Audit Refund/policy snapshot: báo cáo M00 và regression tài chính.
- [x] 4.2–4.4 Duyệt riêng và ghi nhận bằng chứng thủ công: AdminRefundsService, migration 26, HTTP/browser tests.
- [x] 4.5–4.8 Admin điều tra/match/resolve và audit actor: 6 PostgreSQL Admin Bank cases, Admin UI và 20 visual cases mới.
- [x] 4.9–4.10 Cap tiền đã thu, partial/full, retry, race và audit rollback: 5 PostgreSQL Admin Refund cases cùng Refund domain HTTP regression.

Một lượt full visual local bị vô hiệu do agent chính đổi branch trong lúc test chạy: 4 baseline mới tạm vắng nên test ghi ảnh vào working tree. Các ảnh phát sinh đã được lưu riêng trong thư mục tmp, không commit. Đã khôi phục baseline đã commit và chạy lại trên branch ổn định. Kết quả lượt bị vô hiệu không được dùng làm bằng chứng PASS. CI module và integration chạy từ checkout riêng nên không bị ảnh hưởng.

Blocker chuyển tiếp: SePay Test Mode HTTPS/retry/ACK chưa có bằng chứng thực tế và Test Mode chưa có quyền API v2 theo xác nhận người dùng. Không bật production hoặc gửi giao dịch thật. M07 sẽ tách phần độc lập có thể kiểm thử và phần provider verification bị chặn.

Lượt visual local ổn định sau khôi phục đã đạt 204/204, exit 0, với `pnpm --filter frontend exec playwright test --config playwright.visual.config.ts --workers=1 --update-snapshots=none`. Working tree sạch và baseline không bị ghi lại. Kết quả này thay cho lượt local bị vô hiệu, đồng thời bổ sung bằng chứng CI 204/204 ở trên.

### Kế hoạch kỹ thuật M07 — 2026-12-01

- M07a thêm recovery service/scheduler cho ledger `RECEIVED` đã đủ tuổi theo đồng hồ PostgreSQL. Batch nhỏ, cursor `(receivedAt,id)` luân phiên để lỗi lâu không chặn bản ghi khác. Mỗi receipt gọi lại settlement M04, không khóa ledger trước aggregate, không áp dụng dữ kiện API chưa xác minh.
- Thêm monitor chỉ đọc số đếm và tuổi tồn đọng. Bám đúng quy tắc disposition của Admin, mở lại khi có xung đột mới. Theo dõi RECEIVED cũ, ngoại lệ chưa đối soát, Refund chờ/đã duyệt/quá hạn. Giữ health công khai chỉ báo API/DB, không mở dữ liệu tài chính công khai.
- File mới: các service/scheduler Bank reconciliation và monitor cùng unit/PostgreSQL tests; runbook thanh toán. File sửa: `payments.module.ts`, logger allowlist và privacy test, `.env.example`, README, observability và tài liệu tiến độ. Không xóa file, không thêm dependency/schema/migration hay endpoint.
- Config job độc lập với cờ tạo QR và mặc định tắt. Khi rollback tạo QR mới, giữ receiver, đọc attempt và recovery cho attempt cũ. Lỗi job/log/monitor không đổi invariant tài chính và không làm dừng vòng lịch sau.
- Test: phục hồi receipt đã lưu sau lỗi settlement; grace/expiry; cursor fairness khi có lỗi; tranh chấp sweep/webhook; không ghi lại terminal/disposition; counts cùng latest conflict resolution; Refund age; timer overlap/shutdown; redaction. Root review source/diff, full backend checks và CI trước tích hợp.
- M07b `[!]`: người dùng xác nhận chưa có quyền đọc API v2 trong Test Mode. Phát hiện giao dịch chưa từng tới webhook và đối chiếu SePay thực tế chưa thể kiểm chứng. Không gọi API production hoặc giả lập kết quả provider thành bằng chứng thật. HTTPS Test Mode, retry/ACK thực tế và rollout production vẫn là cổng bên ngoài.

### Kiểm thử và review M07a — 2026-12-01

- Full backend unit `pnpm --filter backend test`: 458/458. Full PostgreSQL `test:integration`: 152/152. HTTP `test:e2e`: 291/291. Hai DB test mới được guard và áp đủ 26 migration hiện có; M07a không thay đổi schema.
- Review tìm ra discovery query có thể chậm vô hạn trong lúc DB nghẽn. Đã chuyển clock/candidate/cursor-wrap vào transaction chỉ đọc, timeout statement 5 giây, acquisition 2 giây và transaction 10 giây. Transaction đọc kết thúc trước settlement. Monitor dùng cùng giới hạn và một statement snapshot/count theo giờ DB.
- Sau bản sửa cuối, backend lint/typecheck/build đạt, 30/30 unit/privacy tập trung và 3/3 PostgreSQL recovery cases đạt. Formatter, diff check và secret scan đạt.
- Review Security/Architecture cuối không còn finding cản trở M07a. Test bao gồm grace và rollback cờ tạo QR, phục hồi sau receipt đã commit, sweep/webhook cùng tranh khóa, Booking hết hạn, cursor không bị chặn bởi hàng lỗi, context không lẫn giữa receipt, timer overlap/shutdown, disposition và xung đột mở lại, tuổi Refund của cả hai nguồn.
- Runbook, README và observability đã cập nhật. Provider API v2, HTTPS Test Mode, collector/alert vận hành và rollout ngoài môi trường test vẫn bị chặn hoặc NOT VERIFIED, được ghi tách biệt. Chưa đánh dấu M07a hoàn thành trước CI module và integration.

### Điều chỉnh phạm vi M07: UUID và audit

Review bổ sung xác nhận `ParseUUIDPipe` hiện tại chấp nhận chữ hoa và trả nguyên input, trong khi UUID từ DB có dạng canonical. So sánh chuỗi trong audit disposition và replay BankRefund cần cùng định danh cho hai cách viết. Thêm regression Admin Bank/Refund và snapshot monitor, rồi chuẩn hóa internal UUID khi ghi và lookup audit không phân biệt hoa thường để vẫn đọc lịch sử. Không thay đổi provider transaction ID, mã chuyển khoản, dữ kiện ledger gốc, quyền Admin, số tiền hay schema. Bản sửa cần lint/typecheck/build cùng PostgreSQL các domain bị ảnh hưởng trước khi cập nhật PR.

Đã tái hiện 2 test lỗi trước bản sửa. Bản sửa ghi audit mới theo UUID từ DB, đọc latest audit giữa mọi kiểu chữ và dùng CTE set-based cho monitor để không quét audit lại cho từng ledger. BankRefund replay chuẩn hóa internal UUID nguồn. Backend lint/typecheck/build và 458/458 unit đạt trên bản sửa; 15/15 PostgreSQL Admin Bank/Refund/monitor và 7/7 Admin Bank với match path/attempt UUID viết hoa đạt. Full integration có thêm 2 regression (dự kiến 154 case) đang chạy, chưa ghi PASS trước kết quả. Review độc lập bản diff không còn finding cản trở.

Full integration bản UUID cuối đã đạt 154/154. CI tại `af72f05` đạt Quality/PostgreSQL/browser nhưng visual đạt 203/204 rồi lỗi một ca mobile. Trace run `46497156090` xác nhận một chunk JS bị Chromium `ERR_NO_BUFFER_SPACE` sau navigation, không có request API nên UI giữ session loader. Fixture resource đã trả 503 ổn định; không sửa fixture hoặc product để che lỗi. Workflow Windows chuyển visual sang `--workers=1 --update-snapshots=none`, phù hợp lượt local ổn định 204/204 đã chạy với một worker. Giữ nguyên baseline, assertion, tolerance và timeout; chờ CI mới xác minh.

Lượt một worker tại `1ed0db7` tiếp tục đạt 203/204 và lỗi Search laptop. Trace run `46499149559` ghi cùng lỗi mạng `ERR_NO_BUFFER_SPACE` trên chunk JS trước hydration. Đã đối chiếu [bản sửa upstream Playwright #43605](https://github.com/microsoft/playwright/pull/43605) và package thực tế 1.63.0: thiếu cờ tắt `TcpPortRandomizationWin`. Backport đúng feature entry vào runtime đã pin bằng pnpm patch, giữ Chromium 153.0.8010.12 và mọi default flag khác. Thêm LF rule chỉ cho patch và lock hash để frozen install nhất quán; không nâng hoặc thêm package. Launch kiểm chứng đã thấy đúng cờ mới, một danh sách default flags và browser version giữ nguyên. Frozen install và 24 ca lặp lại hai tình huống visual đang được xác minh trước commit.

Kiểm chứng backport đạt: `pnpm install --frozen-lockfile`; kiểm tra launch args thực tế giữ 16 disabled feature flags gồm cờ TCP mới và đúng Chromium 153.0.8010.12; local visual Search và Vendor error/retry lặp 3 lần trên 4 viewport đạt 24/24 với `--update-snapshots=none`. Lượt local đầu chưa vào test do server khởi động lạnh timeout 60 giây; lượt sau khởi động thành công và đạt toàn bộ assertion/axe/screenshot. Review độc lập xác nhận patch khớp upstream, lock chỉ đổi graph của package được vá và LF được enforce. Chưa ghi full CI PASS cho bản backport trước khi có kết quả.

### Đóng M07a và bàn giao blocker — 2026-12-01

Các trạng thái chờ CI trong nhật ký M07a bên trên đã đóng. PR #57 đã merge vào `feat/sepay-bank-qr` tại `9feacd1567e56ad104c2f26cebfdc238b210c947`. Quality, PostgreSQL, portal journeys và visual đều PASS trên đúng module SHA `96bc15f` và integration SHA `9feacd1`; liên kết ở bảng module. Visual tích hợp xác nhận 204/204, không ghi lại baseline. Không merge branch mặc định hoặc deploy production.

- [x] Phục hồi nội bộ các receipt `RECEIVED` đã lưu sau lỗi settlement, batch/cursor có giới hạn, giữ kiểm tra hạn và khóa M04. Đây là phục hồi ledger nội bộ, không phát hiện giao dịch chưa tới webhook.
- [x] Giám sát nội bộ giao dịch tồn đọng, ngoại lệ, xung đột và Refund chờ/quá hạn; log chỉ giữ dữ liệu cho phép. Cấu hình job mặc định tắt, độc lập với cờ tạo QR.
- [x] Backend `lint`, `typecheck`, `build`; `pnpm --filter backend test` 458/458; `test:integration` 154/154; `test:e2e` 291/291. PostgreSQL CI chạy cả thứ tự thường và đảo đạt 154 ca mỗi lượt. Browser CI đạt 15 portal journeys, 4 Bank QR và 2 Admin finance; visual/axe 204/204.
- [x] Security/Architecture review không còn finding cản trở. Đã sửa UUID casing của audit/refund replay; regression tái hiện trước bản sửa và đạt sau sửa. Không sửa dữ kiện provider, tiền hoặc migration lịch sử.
- [x] README, API docs, observability, env example và [runbook](SEPAY_BANK_QR_RUNBOOK.md) có hướng dẫn rollout/rollback, điều tra, phục hồi và hoàn tiền thủ công.
- [!] M07b: Test Mode chưa có quyền đọc API v2 theo xác nhận người dùng. Chưa triển khai hoặc kiểm chứng đối chiếu statement provider/phát hiện webhook bị bỏ lỡ. Cần quyền đọc đúng môi trường và contract tài khoản, phân trang, dữ kiện tương quan trước khi triển khai phần phụ thuộc.
- [!] M08: HTTPS Test Mode delivery, retry non-2xx, timestamp/HMAC lúc retry, ACK thực tế, collector/alert và diễn tập rollback trên staging còn NOT VERIFIED. Checklist trong runbook đã sẵn sàng; chưa đủ bằng chứng nghiệm thu toàn dự án.

Worktree `D:\AIWebApplication\GoBookNow-sepay-bank-qr` dùng chung repository/remote với `D:\AIWebApplication\GoBookNow`, dành cho branch tích hợp thanh toán. Kiểm tra 2026-12-01 xác nhận thư mục gốc vẫn ở `feat/frontend-neo-brutalism`, HEAD `4fcd748`, tài liệu chưa commit `docs/SEPAY_BANK_QR_MIGRATION.md` có SHA256 `82F6067CE4C10595946BEF1A05E723369D2F2BB06484878FF82D53C107979A1C` không đổi. Không sao chép đè, chuyển branch hoặc xóa thay đổi trong thư mục gốc.
