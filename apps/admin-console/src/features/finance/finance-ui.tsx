import Link from "next/link";
import type { ReactNode } from "react";
import { ApiError } from "@gobook/api-client";
import type {
  BankTransactionStatus,
  RefundSource,
  RefundStatus,
} from "@gobook/api-client/bank-reconciliation";
import { formatDateTime } from "@gobook/api-client/format";
import { Button, EmptyState, SkeletonCards } from "@gobook/ui/primitives";

export const bankStatusLabels: Record<BankTransactionStatus, string> = {
  RECEIVED: "Đã nhận",
  MATCHED: "Đã khớp",
  UNMATCHED: "Chưa khớp",
  AMOUNT_MISMATCH: "Sai số tiền",
  WRONG_DIRECTION: "Giao dịch tiền ra",
  WRONG_ACCOUNT: "Sai tài khoản",
  LATE_PAYMENT: "Thanh toán muộn",
  MANUAL_REVIEW: "Cần đối soát",
};

export const refundSourceLabels: Record<RefundSource, string> = {
  PAYMENT: "Thanh toán đặt chỗ",
  BANK_TRANSACTION: "Giao dịch Bank QR chưa phân bổ",
};

export function refundStatusLabel(refund: {
  status: RefundStatus;
  approvedAt: string | null;
}) {
  if (refund.status === "SUCCEEDED") return "Đã hoàn tiền";
  if (refund.status === "CANCELLED") return "Đã hủy";
  return refund.approvedAt ? "Đã duyệt, chờ chuyển tiền" : "Chờ duyệt";
}

export function refundHref(id: string, source: RefundSource) {
  return `/refunds/${encodeURIComponent(id)}?source=${source}`;
}

export function financeErrorMessage(error: unknown) {
  if (!(error instanceof ApiError))
    return "Chưa kết nối được với GoBookNow. Vui lòng thử lại.";
  const support = error.requestId ? ` Mã hỗ trợ ${error.requestId}.` : "";
  const messages: Record<number, string> = {
    400: "Dữ liệu chưa hợp lệ. Hãy kiểm tra các thông tin đã nhập.",
    401: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
    403: "Tài khoản này chưa có quyền xử lý giao dịch.",
    404: "Không tìm thấy bản ghi tài chính.",
    409: "Trạng thái hoặc số tiền hiện tại chưa cho phép thao tác. Hãy tải lại và kiểm tra thông tin.",
  };
  const codes: Record<string, string> = {
    REFUND_APPROVAL_REQUIRED:
      "Hãy duyệt yêu cầu trước khi ghi nhận đã chuyển tiền.",
    REFUND_EVIDENCE_CONFLICT:
      "Khoản hoàn đã có chứng từ khác. Hãy kiểm tra bản ghi trước khi thao tác lại.",
    REFUND_AMOUNT_EXCEEDS_REMAINING:
      "Số tiền yêu cầu vượt phần tiền còn có thể hoàn.",
    BANK_TRANSACTION_NOT_REFUNDABLE:
      "Giao dịch hiện chưa đủ điều kiện hoàn tiền. Hãy kiểm tra tài khoản nhận và lịch sử đối soát.",
    IDEMPOTENCY_KEY_CONFLICT:
      "Yêu cầu đã được ghi với thông tin khác. Hãy kiểm tra danh sách hoàn tiền.",
    INVALID_REFUND_TRANSITION:
      "Trạng thái hoàn tiền đã thay đổi. Hãy tải lại chi tiết.",
  };
  return (
    ((error.code && codes[error.code]) ||
      messages[error.status] ||
      "GoBookNow chưa xử lý được yêu cầu. Vui lòng thử lại.") + support
  );
}

export function FinanceQueryState({
  query,
  children,
}: {
  query: {
    isError: boolean;
    isPending: boolean;
    error: unknown;
    refetch: () => unknown;
  };
  children: ReactNode;
}) {
  if (query.isPending) return <SkeletonCards count={2} />;
  if (query.isError)
    return (
      <EmptyState
        title="Chưa tải được dữ liệu tài chính"
        action={
          query.error instanceof ApiError && query.error.status === 401 ? (
            <Link href="/login" className="primary-button">
              Đăng nhập lại
            </Link>
          ) : (
            <Button
              type="button"
              variant="secondary"
              onClick={() => void query.refetch()}
            >
              Thử lại
            </Button>
          )
        }
      >
        {financeErrorMessage(query.error)}
      </EmptyState>
    );
  return children;
}

export function FinancePagination({
  page,
  totalPages,
  onPage,
}: {
  page: number;
  totalPages: number;
  onPage: (page: number) => void;
}) {
  if (totalPages < 2 && page === 1) return null;
  return (
    <nav
      className="mt-6 flex flex-wrap items-center justify-center gap-3"
      aria-label="Phân trang"
    >
      <Button
        type="button"
        variant="secondary"
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
      >
        Trang trước
      </Button>
      <span className="text-sm font-semibold">
        Trang {page}/{Math.max(1, totalPages)}
      </span>
      <Button
        type="button"
        variant="secondary"
        disabled={page >= totalPages}
        onClick={() => onPage(page + 1)}
      >
        Trang sau
      </Button>
    </nav>
  );
}

export function FinanceInfo({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt className="section-label">{label}</dt>
      <dd className="mt-1 break-words text-sm">{children || "—"}</dd>
    </div>
  );
}

export function financeDate(value: string | null) {
  return value ? formatDateTime(value) : "—";
}
