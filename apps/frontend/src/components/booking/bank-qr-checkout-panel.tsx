"use client";

import { useQuery } from "@tanstack/react-query";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { getPaymentResult, type BankQrPaymentResponse } from "@/lib/api-client";
import { formatMoney } from "@/lib/format";
import {
  derivePaymentResultViewState,
  isPaymentPollingState,
  PAYMENT_POLL_GRACE_MS,
  PAYMENT_POLL_INTERVAL_MS,
} from "@/lib/payment-result-state";
import { calculateCountdown } from "@/hooks/use-countdown";
import {
  estimatedBankServerTime,
  type BankQrReceipt,
} from "@/hooks/use-bank-qr-checkout";

function bankQrImage(payment: BankQrPaymentResponse): string | null {
  try {
    const url = new URL(payment.qrUrl);
    const expected = {
      acc: payment.bankAccount.accountNumber,
      bank: payment.bankAccount.bankCode,
      amount: payment.amount,
      des: payment.transferContent,
    };
    if (
      url.origin !== "https://vietqr.app" ||
      url.pathname !== "/img" ||
      url.username ||
      url.password ||
      Object.entries(expected).some(([name, value]) => {
        const values = url.searchParams.getAll(name);
        return values.length !== 1 || values[0] !== value;
      })
    )
      return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function BankQrCheckoutPanel({
  receipt,
  bookingId,
  token,
  onToken,
  onConfirmed,
}: {
  receipt: BankQrReceipt;
  bookingId: string;
  token: string | null;
  onToken: (token: string | null) => void;
  onConfirmed?: () => void;
}) {
  const { payment } = receipt;
  const [now, setNow] = useState(() => estimatedBankServerTime(receipt));
  const [copyMessage, setCopyMessage] = useState("");
  const [imageError, setImageError] = useState(false);
  const expiresAt = Date.parse(payment.expiresAt);
  const countdown = calculateCountdown(payment.expiresAt, now);
  const bookingHref = `/bookings/${encodeURIComponent(bookingId)}`;
  const qrImage = bankQrImage(payment);

  const status = useQuery({
    queryKey: ["bank-qr-payment-result", payment.paymentId, token],
    enabled: Boolean(token),
    queryFn: async ({ signal }) => {
      const result = await getPaymentResult(
        payment.paymentId,
        token,
        onToken,
        signal,
      );
      if (result.id !== payment.paymentId || result.booking.id !== bookingId) {
        throw new Error("Unexpected payment result");
      }
      return result;
    },
    retry: false,
    gcTime: 0,
    refetchInterval: ({ state }) =>
      (!state.data ||
        isPaymentPollingState(state.data) ||
        (!state.data.bankQrReviewRequired &&
          derivePaymentResultViewState(state.data) === "EXPIRED")) &&
      estimatedBankServerTime(receipt) < expiresAt + PAYMENT_POLL_GRACE_MS
        ? PAYMENT_POLL_INTERVAL_MS
        : false,
    refetchIntervalInBackground: false,
  });
  const view = status.data && derivePaymentResultViewState(status.data);
  const confirmed = view === "CONFIRMED";

  useEffect(() => {
    if (confirmed) onConfirmed?.();
  }, [confirmed, onConfirmed]);

  useEffect(() => {
    if (confirmed) return;
    const interval = window.setInterval(() => {
      const serverNow = estimatedBankServerTime(receipt);
      setNow(serverNow);
      if (serverNow >= expiresAt) window.clearInterval(interval);
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [receipt, expiresAt, confirmed]);

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyMessage(`Đã sao chép ${label}.`);
    } catch {
      setCopyMessage(
        "Không thể sao chép tự động. Hãy chọn và sao chép thông tin hiển thị.",
      );
    }
  }

  if (confirmed) {
    return (
      <BankStatus title="Thanh toán thành công">
        <p>Đặt chỗ đã được xác nhận.</p>
        <Link className="primary-button mt-4" href={`${bookingHref}#tickets`}>
          Xem vé QR
        </Link>
      </BankStatus>
    );
  }

  if (status.data?.bankQrReviewRequired || view === "RECONCILIATION") {
    return (
      <BankStatus title="Cần hỗ trợ thanh toán">
        <p>
          GoBookNow cần đối soát giao dịch. Hãy giữ biên lai và kiểm tra chi
          tiết đơn trước khi chuyển thêm tiền.
        </p>
        <Link className="secondary-button mt-4" href={bookingHref}>
          Xem chi tiết đơn
        </Link>
      </BankStatus>
    );
  }

  const refresh = (
    <button
      className="secondary-button"
      type="button"
      disabled={status.isFetching}
      onClick={() => void status.refetch()}
    >
      {status.isFetching ? "Đang kiểm tra…" : "Kiểm tra thanh toán"}
    </button>
  );

  if (countdown.isExpired || view === "EXPIRED" || view === "CANCELLED") {
    return (
      <BankStatus
        title={
          view === "CANCELLED"
            ? "Thanh toán đã bị hủy"
            : "Phiên thanh toán đã hết hạn"
        }
      >
        <p>
          Nếu đã chuyển tiền, hãy giữ biên lai và kiểm tra trạng thái đơn. Không
          chuyển thêm tiền theo mã này.
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          {refresh}
          <Link className="ghost-button" href={bookingHref}>
            Xem chi tiết đơn
          </Link>
        </div>
      </BankStatus>
    );
  }

  const time = `${String(countdown.minutes).padStart(2, "0")}:${String(countdown.seconds).padStart(2, "0")}`;
  return (
    <section
      className="panel overflow-hidden"
      aria-label="Thanh toán bằng VietQR"
    >
      <div className="border-b-2 border-line bg-sun/40 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-2xl font-bold">Thanh toán bằng VietQR</h2>
          <p
            className="rounded-lg border-2 border-line bg-canvas px-3 py-1 font-mono font-semibold tabular-nums"
            aria-label={`Thời gian thanh toán còn ${countdown.minutes} phút ${countdown.seconds} giây`}
          >
            {time}
          </p>
        </div>
        <p className="mt-2 text-sm" role="status">
          Đang chờ xác nhận thanh toán
        </p>
      </div>
      <div className="grid min-w-0 gap-5 p-5 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-start sm:p-6">
        {qrImage && !imageError ? (
          <Image
            src={qrImage}
            width={224}
            height={224}
            unoptimized
            referrerPolicy="no-referrer"
            alt="Mã VietQR thanh toán"
            className="mx-auto aspect-square h-auto w-full max-w-56 rounded-lg border-2 border-line bg-white object-contain"
            onError={() => setImageError(true)}
          />
        ) : (
          <p
            className="rounded-lg border-2 border-line bg-canvas p-4 text-sm"
            role="status"
          >
            Chưa tải được mã QR. Bạn có thể nhập thông tin chuyển khoản bên
            cạnh.
          </p>
        )}
        <div className="min-w-0">
          <p className="text-sm text-muted">
            Quét QR bằng ứng dụng ngân hàng hoặc nhập đúng thông tin dưới đây.
          </p>
          <dl className="mt-3 grid gap-2 break-words text-sm">
            <BankDetail label="Ngân hàng">
              {payment.bankAccount.bankCode}
            </BankDetail>
            <BankDetail label="Chủ tài khoản">
              {payment.bankAccount.accountName}
            </BankDetail>
            <BankDetail label="Số tài khoản">
              <span className="select-all break-all font-mono">
                {payment.bankAccount.accountNumber}
              </span>
              <CopyButton
                label="số tài khoản"
                onCopy={() =>
                  void copy("số tài khoản", payment.bankAccount.accountNumber)
                }
              />
            </BankDetail>
            <BankDetail label="Số tiền">
              <strong>{formatMoney(payment.amount, payment.currency)}</strong>
            </BankDetail>
            <BankDetail label="Nội dung chuyển khoản">
              <span className="select-all break-all font-mono">
                {payment.transferContent}
              </span>
              <CopyButton
                label="nội dung chuyển khoản"
                onCopy={() =>
                  void copy("nội dung chuyển khoản", payment.transferContent)
                }
              />
            </BankDetail>
          </dl>
          {copyMessage && (
            <p className="mt-2 text-sm" role="status">
              {copyMessage}
            </p>
          )}
        </div>
      </div>
      <div className="space-y-3 border-t-2 border-line p-5 sm:p-6">
        <p className="text-sm text-muted">
          Nếu đã chuyển khoản hoặc nhập sai thông tin, hãy giữ biên lai và kiểm
          tra trạng thái trước khi gửi thêm tiền.
        </p>
        {status.isError && (
          <p className="text-sm text-danger" role="alert">
            Chưa đọc được trạng thái thanh toán. Vui lòng kiểm tra lại.
          </p>
        )}
        <div className="flex flex-wrap gap-3">{refresh}</div>
      </div>
    </section>
  );
}

function BankStatus({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      className="panel p-5 sm:p-6"
      aria-label="Trạng thái thanh toán VietQR"
      aria-live="polite"
    >
      <h2 className="text-2xl font-bold">{title}</h2>
      <div className="mt-3 text-sm">{children}</div>
    </section>
  );
}

function BankDetail({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-b border-line/20 pb-2">
      <dt className="text-muted">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-2 font-semibold">
        {children}
      </dd>
    </div>
  );
}

function CopyButton({ label, onCopy }: { label: string; onCopy: () => void }) {
  return (
    <button
      type="button"
      className="rounded-md border border-line px-2 py-1 text-xs font-semibold"
      aria-label={`Sao chép ${label}`}
      onClick={onCopy}
    >
      Sao chép
    </button>
  );
}
