# Contract API Bank QR

Thiết kế M01 ngày 2026-11-30. Các route Bank QR và Bank Webhook dưới đây là contract cho M02–M05. Xem [migration](SEPAY_BANK_QR_MIGRATION.md) để kiểm tra trạng thái triển khai.

## Khởi tạo và đọc checkout

| Request | Quyền và dữ liệu |
| --- | --- |
| `POST /api/v1/payments/sepay/bank-qr` | CUSTOMER sở hữu Booking, body `{ "bookingId": "<UUID>" }`. Xác thực UUID và từ chối trường dư như amount, reference hoặc account. |
| `GET /api/v1/payments/sepay/bank-qr?bookingId=<UUID>` | CUSTOMER sở hữu Booking. Đọc attempt có thể tiếp tục, không tạo attempt. |
| `GET /api/v1/payments/:paymentId` | Chủ sở hữu Payment. Giữ response hiện hữu; thêm trạng thái checkout Bank QR theo nhu cầu M05, dạng tương thích ngược. |
| `POST /api/v1/payments/sepay` | Hosted Checkout hiện hữu. `method: POST` trong response legacy là HTTP form method. |

Response Bank QR sử dụng `method: "BANK_QR"` tại route riêng. Amount là chuỗi số nguyên thập phân VND, theo quy ước API Payment hiện tại. `serverTime` và `expiresAt` dạng ISO 8601 UTC. `null` và dữ liệu tài khoản rỗng không hợp lệ đối với attempt Bank QR.

| Trường | Kiểu | Nguồn |
| --- | --- | --- |
| `paymentId`, `attemptId` | UUID | Payment của Booking và attempt đang dùng |
| `method` | `BANK_QR` | `PaymentAttempt.method` |
| `amount`, `currency` | Chuỗi thập phân nguyên dương, `VND` | Snapshot attempt từ tổng Booking đã xác thực ở backend |
| `bankAccount` | `{ bankCode, accountNumber, accountName }`, các trường là chuỗi | Snapshot lúc tạo attempt |
| `transferContent` | Chuỗi `GBQ` + 20 ký tự hex viết hoa | Reference duy nhất của attempt, dịch vụ tạo theo tài khoản chính TPBank |
| `qrUrl` | Chuỗi URL | Dựng từ snapshot và nội dung chuyển khoản |
| `expiresAt`, `serverTime` | Chuỗi ngày giờ | Hạn Booking/Reservation và thời gian backend lấy sau khóa |

Yêu cầu khởi tạo lại trong thời hạn trả cùng attempt Bank QR. Khi một attempt đang còn hiệu lực, chỉ cung cấp luồng tiếp tục đúng phương thức đó. Backend chọn phương thức tạo mới qua feature flag. Kể cả khi tắt flag, Hosted Checkout không được lấy Bank QR attempt để tạo form hoặc tạo Hosted attempt song song. Backend tiếp tục cho đọc Bank QR attempt hiện có và xử lý giao dịch đã gửi tới. Kiểm tra quyền sở hữu, Booking `PENDING_PAYMENT`, các Reservation `HELD` còn hạn và amount dương trước khi trả QR. Giữ lỗi chuẩn của service khi Booking không thể thanh toán. M02 xác định mã lỗi riêng cho thiếu attempt, Bank QR tắt và có attempt thuộc phương thức khác để UI tiếp tục đúng luồng.

UI chỉ chuyển sang đã thanh toán khi backend xác nhận Payment thành công và Booking đã được xác nhận. Các ngoại lệ tiền vào hiển thị thông tin hỗ trợ dành cho chủ sở hữu qua API status. Các chi tiết giao dịch chưa khớp và công cụ phân bổ thuộc Admin.

M02 đọc `SEPAY_BANK_QR_ENABLED` ở backend, mặc định tắt. Khi thử bằng fixture, cấu hình `SEPAY_BANK_QR_ACCOUNT_NUMBER` và `SEPAY_BANK_QR_ACCOUNT_NAME` trong môi trường test. Tài khoản chính dùng bank code `TPBank` và URL `https://vietqr.app/img`. Response chứa dữ liệu thanh toán cho chính chủ Booking và gửi `Cache-Control: private, no-store`. `GET` đọc snapshot không phụ thuộc cấu hình tài khoản hiện hành. Giữ cờ tạo QR tắt ở môi trường khách hàng cho tới khi receiver, matching và rollout qua kiểm thử. [VietQR động](https://developer.sepay.vn/vi/tien-ich-khac/tao-qr-code)

| HTTP và code | Điều kiện |
| --- | --- |
| `404 BANK_QR_ATTEMPT_NOT_FOUND` | GET chưa có Bank QR attempt đang chờ thanh toán hoặc attempt đã quá hạn. |
| `409 BANK_QR_DISABLED` | POST Bank QR cần tạo attempt mới trong khi cờ đang tắt. Attempt Bank QR còn hiệu lực vẫn có thể được đọc hoặc tiếp tục. |
| `409 HOSTED_CHECKOUT_ACTIVE` | POST Bank QR khi Booking đã có Hosted Checkout attempt còn hiệu lực. |
| `409 BANK_QR_ACTIVE` | POST Hosted Checkout khi Booking đã có Bank QR attempt còn hiệu lực. |
| `409 BANK_QR_REQUIRED` | POST Hosted Checkout cần tạo attempt mới khi cờ Bank QR đang bật. |
| `503 INTERNAL_SERVER_ERROR` | Thiếu hoặc sai cấu hình tài khoản lúc tạo Bank QR mới. Bộ lọc lỗi che mã nội bộ `BANK_QR_CONFIGURATION_INVALID`. Transaction không tạo Payment hoặc attempt. |

## Bank Transaction Webhook

`POST /api/v1/webhooks/sepay/bank-transactions` dùng Bank Webhook HMAC-SHA256. Xác thực `X-SePay-Timestamp` và `X-SePay-Signature` trên raw body trước xử lý. Merchant Gateway IPN tiếp tục ở `/api/v1/webhooks/sepay/ipn` với hợp đồng cũ. [Bank authentication](https://developer.sepay.vn/vi/sepay-webhooks/xac-thuc) · [Gateway IPN](https://developer.sepay.vn/vi/cong-thanh-toan/IPN)

Khai báo `SEPAY_BANK_WEBHOOK_SECRET` riêng ở backend. Giá trị không dành cho client hoặc biến `NEXT_PUBLIC_*`. Production yêu cầu secret riêng tối thiểu 32 byte khi bật tạo QR hoặc cấu hình receiver. Tắt cờ tạo QR không tắt receiver đã có secret. Chữ ký dùng bytes gốc của JSON, dạng `sha256=<hex>`. Timestamp là Unix seconds và lệch tối đa 5 phút. Route giới hạn body 64 KiB và không nhận nội dung nén.

| Provider field | Cách lưu và kiểm tra |
| --- | --- |
| `id` | Decimal integer của Bank Webhook, lưu chính xác dạng chuỗi trong ledger. Từ chối loss of precision, hoặc đọc bằng parser giữ số nguyên nguyên vẹn. Khóa `(provider, providerTransactionId)` của ledger độc lập với Gateway. |
| `gateway`, `accountNumber`, `subAccount` | Chuẩn hóa bank code, giữ account ở dạng chuỗi để bảo toàn số 0 đầu, chuẩn hóa sub-account rỗng thành null. Đối chiếu snapshot của attempt và phạm vi account được cấu hình. |
| `transferType`, `transferAmount` | Chỉ nhận hướng được provider định nghĩa. Giao dịch ra được lưu để đối soát. Số tiền dương dạng số nguyên VND, chuyển sang `bigint` có kiểm tra. |
| `transactionDate` | Parse định dạng giờ Việt Nam mà provider công bố. Lưu timestamp có timezone. Backend có `receivedAt` độc lập. |
| `code`, `content`, `referenceCode` | Giữ riêng mã `code` và các token GBQ hoàn chỉnh từ `content`, chuẩn hóa chữ ASCII thành viết hoa trước khi so khớp. Hai nguồn mâu thuẫn đưa vào đối soát. `referenceCode` là mã ngân hàng dùng cho reconciliation. Lưu dữ kiện có cấu trúc và fingerprint, chỉ giữ token thanh toán từ nội dung để tránh lưu mô tả tùy ý hoặc thông tin cá nhân. |

ACK là HTTP `201` và `{ "success": true }` sau khi dữ liệu commit. Lỗi xác thực, payload sai hoặc lỗi persist trả HTTP lỗi. Cùng ID và fingerprint thì ACK như replay. Cùng ID với dữ kiện khác giữ nguyên ledger gốc và lưu một hồ sơ xung đột đã lọc theo fingerprint. M04 cần kiểm tra xung đột dưới khóa ledger trước khi tự áp dụng. Nếu giao dịch đã được áp dụng trước khi xung đột đến, giữ lịch sử và đưa hồ sơ mới vào đối soát. M03/M08 xác minh ACK/retry và mã thanh toán bằng fixture và SePay Test Mode. [Payload và ACK](https://developer.sepay.vn/vi/sepay-webhooks/tich-hop-webhook) · [Quy tắc retry](https://developer.sepay.vn/vi/sepay-webhooks/xu-ly-loi)

## Tương thích và rollback

- Migration ghi mặc định `HOSTED_CHECKOUT` cho attempt cũ và writer cũ. Bank QR dùng ledger riêng, `PaymentAttempt.providerTransactionId` vẫn là định danh của Gateway.
- Ledger giữ các giao dịch chưa áp dụng, kể cả sai amount, sai account hoặc đến muộn. `matchedAttemptId` thể hiện attempt liên quan để điều tra. `appliedPaymentId` chỉ dành cho giao dịch Bank đã được áp dụng thành công, unique trên Payment.
- Gateway IPN chỉ tìm và khóa Hosted attempt. Bank matching chỉ áp dụng vào Bank QR attempt, kiểm tra booking/payment, method và giao dịch thắng dưới khóa chung. Khóa unique của ledger bảo vệ Bank với Bank. Kiểm tra dưới khóa aggregate bảo vệ cả cạnh tranh Gateway với Bank.
- Tắt feature flag tạo QR mới trước khi rollback. Giữ receiver và khả năng đọc attempt Bank QR đã tạo. Giữ schema và lịch sử để tiếp tục đối soát.

## Hành vi frontend M05

Checkout và trang theo dõi Booking đọc attempt Bank QR hiện có từ backend. Khởi tạo QR trả cùng attempt còn hiệu lực. Khi cờ tạo QR tắt hoặc Hosted attempt đang hoạt động, giao diện tiếp tục Hosted Checkout theo response backend.

Response Payment có thể có `bankQrReviewRequired: true` cho giao dịch Bank liên kết đúng tài khoản và cần xử lý muộn hoặc sai số tiền. Trường này chỉ phục vụ hướng dẫn hỗ trợ. Backend vẫn quyết định trạng thái Payment và Booking. Payment status dùng `Cache-Control: private, no-store`.

QR hiển thị số tiền và nội dung từ snapshot, có nút sao chép. Countdown dùng serverTime với đồng hồ monotonic, poll mỗi 2,5 giây khi hiển thị, giới hạn khoảng hai phút sau hạn hoặc lúc mở trang. Trang kết quả và liên kết hỗ trợ giữ khả năng tra cứu khoản đến muộn sau tải lại.

## Admin reconciliation và Refund M06

Tất cả endpoint bên dưới yêu cầu ADMIN, dùng danh tính từ access token để ghi audit. Trường amount là chuỗi số nguyên VND. Tài khoản trên màn hình điều tra được che, dữ kiện giao dịch gốc và hồ sơ xung đột được giữ nguyên.

| Request | Chức năng |
| --- | --- |
| `GET /admin/bank-transactions` | Danh sách theo page/limit/status/search. |
| `GET /admin/bank-transactions/:id` | Chi tiết giao dịch, xung đột, audit và nghĩa vụ hoàn. |
| `POST /admin/bank-transactions/:id/match` | Body `{attemptId, reason}`, kiểm tra và xác nhận theo M04 dưới khóa. |
| `POST /admin/bank-transactions/:id/resolve` | Body `{reason}`, ghi nhận disposition trong audit, giữ lịch sử tiền và trạng thái tài chính. |
| `POST /admin/bank-transactions/:id/refunds` | Tạo nghĩa vụ hoàn tiền Bank chưa phân bổ, body `{amount, reasonNote?}`, bắt buộc Idempotency-Key. |
| `GET /admin/refunds` | Danh sách theo source `PAYMENT` hoặc `BANK_TRANSACTION`. |
| `GET /admin/refunds/:id` | Chi tiết theo source, trạng thái, actor và bằng chứng. |
| `POST /admin/refunds/:id/approve` | Phê duyệt nghĩa vụ, giữ PENDING. |
| `POST /admin/refunds/:id/complete` | Ghi nhận chuyển tiền thủ công với transferReference và evidenceNote, sau phê duyệt. |

Khoản Bank đã áp dụng vào Payment chỉ có thể đi qua Refund của Payment. Khoản chưa áp dụng dùng BankRefund, giữ tổng pending và succeeded trong số tiền nhận. Matching và hoàn tiền cùng khóa ledger để ngăn dùng một khoản thu hai lần. Giao dịch không đủ điều kiện hoặc Booking hết hạn được đưa vào đối soát.

`complete` bắt buộc `transferReference`, `evidenceNote` là tùy chọn. Bằng chứng và người ghi nhận được giữ nguyên khi retry; khác bằng chứng trả 409. Hệ thống không thực hiện chuyển tiền. Một Admin có thể thực hiện cả hai bước; hai bước là hai thao tác riêng. Operator đối chiếu số tiền thực chuyển và các nghĩa vụ được gộp trước khi ghi nhận, vì mã chuyển khoản không bị giới hạn unique giữa các Refund.

Hồ sơ provider cùng ID nhưng khác dữ kiện chặn match và hoàn tiền, kể cả khi Refund đã được duyệt. `resolve` chỉ ghi kết luận điều tra, không bỏ chặn xung đột tài chính và không sửa dữ kiện gốc. MVP chưa có chính sách adjudication cho phép chọn dữ kiện nào thắng. Bản ghi lịch sử SUCCEEDED trước migration được giữ nguyên với bằng chứng null; không được tự bịa chứng từ để backfill.

UUID nội bộ trong các route Admin dùng cùng định danh khi viết hoa hoặc thường. Audit mới ghi UUID canonical từ DB; lookup vẫn đọc được audit lịch sử khác kiểu chữ. Retry cùng BankRefund không đổi nghĩa khi chỉ đổi kiểu chữ UUID nguồn. Provider transaction ID, mã chuyển khoản và nội dung chứng từ giữ nguyên quy tắc riêng.
