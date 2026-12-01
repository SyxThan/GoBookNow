# Vận hành SePay Bank QR

GoBookNow dùng một tài khoản chính TPBank tập trung. Khách chuyển khoản theo VietQR của từng attempt. Admin đối soát và ghi nhận hoàn tiền thủ công. Kiểm tra các kết quả CI và trạng thái triển khai trong [kế hoạch migration](SEPAY_BANK_QR_MIGRATION.md). Chi tiết các route và quyền nằm trong [API Bank QR](SEPAY_BANK_QR_API.md).

| Cổng kiểm chứng                                                  | Trạng thái                                                                                                                  |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Tích hợp nội bộ và browser với fixture tổng hợp                  | Đã có bằng chứng M02–M06 trong tài liệu migration.                                                                          |
| SePay Test Mode gửi Bank Webhook đến HTTPS, retry và ACK         | **NOT VERIFIED**. Cần chạy trên tài khoản được cấp Test Mode.                                                               |
| Đọc giao dịch API v2 và phát hiện webhook chưa tới               | **BLOCKED**. Ngày 2026-12-01 người dùng xác nhận Test Mode chưa có quyền đọc. Job nội bộ chỉ thấy bản ghi đã vào GoBookNow. |
| Collector, cảnh báo, rollback với provider và cutover production | **NOT VERIFIED**. Cần xác minh trên staging và có phê duyệt trước cutover.                                                  |

## Cấu hình trước triển khai

1. Xác nhận môi trường, đích PostgreSQL và phiên bản ứng dụng có cả hai luồng thanh toán. Kiểm tra sao lưu theo chính sách triển khai. Dùng danh tính triển khai để áp dụng migration additive đã commit và kiểm tra trạng thái.
2. Giữ `SEPAY_BANK_QR_ENABLED=false` khi deploy lần đầu. Đặt `SEPAY_BANK_QR_ACCOUNT_NUMBER` và `SEPAY_BANK_QR_ACCOUNT_NAME` trong cấu hình backend khi có tài khoản đúng môi trường. Số tài khoản là chuỗi để bảo toàn số 0 đầu. Bank code của snapshot là `TPBank`, tài khoản chính, sub-account rỗng.
3. Cấp `SEPAY_BANK_WEBHOOK_SECRET` riêng qua kho bí mật của backend. Production đòi tối thiểu 32 byte. Giữ cấu hình Hosted Checkout và `SEPAY_IPN_SECRET` cho Gateway. Xác nhận ingress bảo toàn body, giới hạn và rate-limit đúng route. Đồng bộ đồng hồ hệ thống.
4. Thu stdout JSON về collector và cấu hình cảnh báo trước khi bật job. Kiểm tra dashboard theo môi trường, release và phạm vi replica. Chỉ lưu bằng chứng đã lọc gồm count, request ID hợp lệ, commit và mốc UTC.

```powershell
# Executor triển khai đã được cấp DATABASE_URL đúng môi trường.
pnpm --filter backend exec prisma migrate deploy
pnpm --filter backend exec prisma migrate status
```

`POST /api/v1/webhooks/sepay/bank-transactions` nhận `application/json` tối đa 64 KiB, không nén. HMAC-SHA256 ký `timestamp + "." + raw request body` trên bytes gốc. Header là `X-SePay-Timestamp` (Unix seconds, lệch tối đa ±300 giây) và `X-SePay-Signature: sha256=<hex>`. Proxy phải chuyển tiếp body nguyên vẹn. Gateway tiếp tục dùng `POST /api/v1/webhooks/sepay/ipn` và hợp đồng IPN cũ. Proxy local minh họa trong README chỉ mở route IPN.

GoBookNow trả HTTP `201` và `{"success":true}` sau khi lưu và xử lý lần nhận thành công. Replay hợp lệ trả cùng ACK. Nếu lưu hoặc xử lý lỗi, response là HTTP lỗi. Ledger đã commit trước lỗi xử lý sẽ giữ `RECEIVED` cho retry hoặc job. Cùng ID nhưng khác dữ kiện đã chuẩn hóa tạo hồ sơ xung đột và giữ ledger gốc. Dựa vào trạng thái Payment/Booking và Admin để xác định khoản đã áp dụng hay đang chờ đối soát. [Xác thực Bank Webhook](https://developer.sepay.vn/vi/sepay-webhooks/xac-thuc) · [Payload và ACK](https://developer.sepay.vn/vi/sepay-webhooks/tich-hop-webhook)

## Checklist SePay Test Mode

Đánh dấu **NOT VERIFIED** cho từng mục chưa có bằng chứng. Chỉ thao tác trên tài khoản Test Mode và staging được phê duyệt. Ghi thời điểm, release, trạng thái delivery, request ID và trạng thái Admin đã che. Bỏ chữ ký, secret, raw body và số tài khoản đầy đủ khỏi ticket hỗ trợ.

- [ ] Xác minh Dashboard Test Mode có đúng tài khoản chính TPBank nhận tiền. Dùng HTTPS staging cho đúng Bank Webhook, chọn HMAC-SHA256 và giữ Gateway IPN riêng.
- [ ] Kiểm tra cấu hình provider hỗ trợ prefix `GBQ` và hậu tố 20 ký tự. GoBookNow sinh `GBQ` + 20 ký tự hex viết hoa. Kiểm tra scope có cả giao dịch thiếu `code` và Admin thấy khoản chưa khớp khi thiếu mã hợp lệ trong nội dung.
- [ ] Tạo Booking test và VietQR trên staging. Đối chiếu amount, reference và tài khoản với backend. Gửi giao dịch mô phỏng có mã theo Test Mode. Lưu bằng chứng delivery hợp lệ, ACK `201` và `{"success":true}`, một Payment thành công, Booking/Reservation xác nhận và một bộ vé. Xác nhận thêm receipt thiếu mã được ACK và hiện ở Admin.
- [ ] Dùng ingress staging hoặc công cụ delivery thử của provider để diễn tập lỗi có kiểm soát. Quan sát thao tác retry sau non-2xx, HMAC và timestamp hợp lệ lúc retry. Khi phục hồi, kiểm tra ACK, một ledger và một lần áp dụng. Ghi rõ nếu Test Mode chưa cung cấp công cụ kiểm tra.
- [ ] Diễn tập rollback với một Bank attempt, một Hosted attempt và một Booking mới sau khi tắt cờ. Kiểm tra hai receiver và khoản Bank đến sau hạn.
- [ ] Đối chiếu API v2 vẫn **BLOCKED** đến khi Test Mode được cấp quyền đọc. Khi có quyền, xác minh riêng phạm vi tài khoản, phân trang, cursor, dữ kiện tương quan và cách xử lý trường hợp mơ hồ. ID webhook là số thập phân, ID API v2 dùng định dạng khác. Chưa có lời gọi API v2 trong M07a. Không dùng credential hoặc tài khoản production để bù quyền Test Mode.

[SePay Test Mode](https://developer.sepay.vn/vi/sepay-webhooks/test-mode/bat-dau-nhanh) · [Mã thanh toán](https://developer.sepay.vn/vi/sepay-webhooks/cau-hinh-ma-thanh-toan) · [Quy tắc retry công bố](https://developer.sepay.vn/vi/sepay-webhooks/xu-ly-loi) · [API v2 danh sách giao dịch](https://developer.sepay.vn/vi/sepay-api/v2/giao-dich/danh-sach)

## Rollout và rollback

**Rollout**

1. Deploy backend, frontend và Admin hỗ trợ hai luồng. Giữ cờ tạo QR tắt, kiểm tra Hosted Checkout/IPN, Bank receiver, quyền Admin và các migration.
2. Hoàn tất checklist staging. Bật M07a trên một tiến trình backend được chỉ định cho mỗi database và quan sát collector qua nhiều chu kỳ. Kiểm tra hàng chờ, ngoại lệ, xung đột và Refund quá hạn. Phân công người xử lý sai lệch.
3. Sau phê duyệt, đặt `SEPAY_BANK_QR_ENABLED=true` trên deployment được chọn. Cờ tác động yêu cầu tạo attempt mới theo cấu hình từng replica. Cập nhật đồng nhất các replica phục vụ cùng môi trường. Canary theo cohort cần phân tuyến nhất quán ở tầng triển khai. Attempt Hosted còn hạn tiếp tục dùng Hosted Checkout.
4. Quan sát tỷ lệ lỗi checkout, receiver, độ trễ và ngoại lệ. Tắt tạo QR khi có vấn đề xác thực, ACK, số tiền, phân bổ, cấp vé hoặc không thể theo dõi tồn đọng. Duy trì hỗ trợ khách đã có QR.

**Rollback**

1. Đặt `SEPAY_BANK_QR_ENABLED=false` trên mọi replica. Xác nhận Booking mới đủ điều kiện dùng Hosted Checkout. Dùng phiên bản ứng dụng còn hỗ trợ đọc và tiếp tục Bank attempt theo snapshot. Hosted attempt cũ hoàn tất qua Gateway IPN.
2. Giữ Bank receiver, route đọc/trạng thái, Admin, job phục hồi đang bật, cấu hình tài khoản, secret và snapshot lịch sử. Giữ đăng ký webhook của tài khoản vẫn có thể nhận khoản đến muộn. Nếu sự cố buộc dừng job, điều khiển cờ job riêng và theo dõi backlog trong thời gian gián đoạn.
3. Kiểm tra Bank receipt hợp lệ vẫn hoàn tất attempt cũ, khoản quá hạn vào đối soát và Gateway IPN vẫn xử lý Hosted attempt. Theo dõi đến khi các khoản được xử lý. Dùng hotfix tương thích schema hiện tại nếu cần. Không chạy down migration, reset, drop bảng hay xóa ledger, Refund hoặc snapshot.

## Phục hồi và giám sát M07a

Job nội bộ bật độc lập với cờ tạo QR và bắt đầu sau một chu kỳ. Job dùng đồng hồ PostgreSQL để đọc batch giới hạn các ledger SePay `RECEIVED` đủ tuổi, theo cursor `(receivedAt, id)`. Cursor đi qua cả bản ghi lỗi và quay lại lúc hết danh sách. Job gọi lại bộ xử lý M04 dùng khóa và kiểm tra hạn, giữ Payment đã áp dụng duy nhất và không hồi sinh Booking hết hạn. Từng tiến trình bỏ qua tick nếu lượt trước còn chạy. Nhiều replica có thể đọc trùng bản ghi do scheduler không có lease chung. Theo dõi kết quả triển khai M07a trong [kế hoạch migration](SEPAY_BANK_QR_MIGRATION.md).

| Biến backend                                           | Mặc định | Giới hạn       | Ý nghĩa                                                 |
| ------------------------------------------------------ | -------- | -------------- | ------------------------------------------------------- |
| `SEPAY_BANK_RECONCILIATION_ENABLED`                    | `false`  | Chỉ `true` bật | Bật job phục hồi và giám sát.                           |
| `SEPAY_BANK_RECONCILIATION_INTERVAL_SECONDS`           | `60`     | 1–3600         | Khoảng giữa các lần chạy.                               |
| `SEPAY_BANK_RECONCILIATION_BATCH_SIZE`                 | `20`     | 1–500          | Giới hạn bản ghi phục hồi mỗi lượt.                     |
| `SEPAY_BANK_RECONCILIATION_MIN_AGE_SECONDS`            | `30`     | 1–86400        | Tuổi tối thiểu của receipt `RECEIVED` được job xem xét. |
| `SEPAY_BANK_RECONCILIATION_ALERT_AFTER_SECONDS`        | `300`    | 1–604800       | Ngưỡng tuổi cho receipt tồn đọng và ngoại lệ mở.        |
| `SEPAY_BANK_RECONCILIATION_REFUND_ALERT_AFTER_SECONDS` | `86400`  | 1–2592000      | Ngưỡng tuổi của Refund còn chờ, tính từ lúc yêu cầu.    |

Thu heartbeat `payment.bank_monitoring.heartbeat`, cảnh báo `payment.bank_monitoring.alert` và lỗi `payment.bank_monitoring.failed` vào collector. Cảnh báo heartbeat vắng liên tiếp ở môi trường đã bật job, lỗi xử lý/query và gauge tồn đọng/ngoại lệ/xung đột/Refund quá hạn. Collector lấy giá trị cao nhất ở cùng cửa sổ quan sát cho gauge của các replica cùng DB. Xem [cấu hình cảnh báo](../OBSERVABILITY.md#bank-qr-recovery-and-alerts) và [bằng chứng M07](SEPAY_BANK_QR_MIGRATION.md). Collector và cảnh báo triển khai thực tế vẫn **NOT VERIFIED**.

## Điều tra và hoàn tiền

1. Tra mã hỗ trợ/request ID ở collector theo môi trường và release. Nếu kho dữ liệu đã được phân quyền cho thấy có giao dịch nhưng Admin thiếu bản ghi, kiểm tra delivery trace, route, auth, thời gian và non-2xx. Dùng chức năng retry của provider nếu được cấp. Xác nhận đúng bản ghi và nguồn trước khi replay. Lưu trường hợp thiếu bằng chứng cho Finance, giữ ledger do receiver tạo và trạng thái do backend quyết định.
2. Mở Admin → **Đối soát Bank QR**, lọc theo ID hoặc reference. Kiểm tra tài khoản đã che, chiều tiền, amount, mã thanh toán, token trong nội dung, giờ chuyển/giờ nhận và lịch sử. Với receipt đủ điều kiện, lấy Attempt ID ở **Giao dịch**, đối chiếu Booking rồi nhập lý do và khớp thủ công. Backend kiểm tra tài khoản, số tiền, hạn và trạng thái dưới khóa.
3. Nếu receipt xung đột, xem các hồ sơ và ghi kết quả xử lý kèm lý do đã lọc thông tin nhạy cảm. Disposition chỉ tạo audit. Xung đột vẫn chặn khớp và hoàn tiền. Hồ sơ xung đột mới có thể mở lại điều tra. Chuyển Finance các trường hợp cần chính sách phân xử ngoài MVP.
4. Khoản đã áp dụng dùng Refund của Payment. Với khoản Bank tiền vào chưa phân bổ đủ điều kiện, tạo yêu cầu hoàn ở trang chi tiết. Kiểm tra tổng khoản hoàn đang chờ và đã hoàn trong giới hạn số tiền đã thu. Retry cùng yêu cầu API phải giữ `Idempotency-Key` và payload.
5. Admin kiểm tra rồi chọn **Duyệt hoàn tiền**. Nghĩa vụ vẫn `PENDING`. Finance chuyển trả thủ công qua hệ thống ngân hàng được phê duyệt. Kiểm tra số tiền, người nhận, mã giao dịch thực và nghĩa vụ dùng chung mã. Admin nhập mã và ghi chú chứng từ cần thiết rồi chọn **Ghi nhận hoàn tiền**. Xác nhận `SUCCEEDED`, người duyệt, người ghi nhận, số tiền và audit. Giữ bằng chứng trống theo migration cho bản ghi lịch sử thiếu chứng từ.

## Diễn tập nội bộ

Cấu hình theo [Integration testing](../INTEGRATION_TESTING.md) và [Browser E2E](../E2E_TESTING.md). Dùng PostgreSQL kiểm thử tách biệt, `NODE_ENV=test` và `INTEGRATION_TEST_ALLOW_CLEANUP=1` theo guard của runner. Fixture tổng hợp dùng credential kiểm thử. Bank QR browser xử lý ảnh QR cục bộ, không gọi SePay.

```powershell
pnpm --filter backend test:integration:prepare
pnpm --filter backend test:integration sepay-bank-qr.int-spec.ts
pnpm --filter backend test:integration sepay-bank-webhook.int-spec.ts
pnpm --filter backend test:integration sepay-bank-reconciliation.int-spec.ts
pnpm test:e2e:prepare
pnpm test:e2e
pnpm --filter backend exec node ../frontend/node_modules/@playwright/test/cli.js test --config ../frontend/e2e/journey/playwright.bank-qr.config.mts
pnpm --filter backend exec node ../frontend/node_modules/@playwright/test/cli.js test --config ../frontend/e2e/journey/playwright.admin-finance.config.mts
```

Test toggle/account rotation kiểm tra snapshot sau khi tắt cờ và tách biệt Hosted/Bank attempt. Browser Bank/Admin kiểm tra HMAC tổng hợp, xác nhận, cấp vé và hoàn thủ công qua giao diện. Ghi bằng chứng CI theo SHA trong [kế hoạch migration](SEPAY_BANK_QR_MIGRATION.md). Diễn tập HTTPS, retry/ACK và rollback tại nhà cung cấp vẫn **NOT VERIFIED**.
