"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { BookingExpiredState } from "@/components/booking/booking-expired-state";
import { BankQrCheckoutPanel } from "@/components/booking/bank-qr-checkout-panel";
import { BookingHeldCard } from "@/components/booking/booking-held-card";
import { BookingSummary } from "@/components/booking/booking-summary";
import { QuantitySelector } from "@/components/booking/quantity-selector";
import {
  createBookingHold,
  getMyBooking,
  getPublicService,
  listPublicSlots,
  login,
  validateVoucher,
  type BookingHoldResponse,
  type VoucherQuote,
} from "@/lib/api-client";
import {
  startBookingPayment,
  useBankQrCheckout,
  useClosedBookingPayment,
} from "@/hooks/use-bank-qr-checkout";
import {
  toFriendlyBookingError,
  type FriendlyBookingError,
} from "@/lib/booking-errors";
import {
  clearCheckoutDraft,
  clearHeldBooking,
  clearHoldAttempt,
  ensureHoldAttempt,
  readCheckoutDraft,
  readHeldBooking,
  replaceHoldAttempt,
  saveCheckoutDraft,
  saveHeldBooking,
  type CheckoutDraft,
} from "@/lib/booking-storage";
import {
  canInitiateSePay,
  type CheckoutPaymentState,
} from "@/lib/checkout-payment-state";
import { toFriendlyPaymentError } from "@/lib/payment-errors";
import { submitExternalPaymentForm } from "@/lib/payment-form";
import { isFutureOpenSlot } from "@/lib/slots";
import { formatMoney } from "@/lib/format";

type CheckoutState =
  | { step: "SUMMARY" }
  | { step: "CREATING_HOLD" }
  | { step: "ERROR"; error: FriendlyBookingError }
  | { step: "HELD"; booking: BookingHoldResponse; priceChanged: boolean }
  | { step: "EXPIRED"; booking: BookingHoldResponse };

type HoldVariables = {
  draft: CheckoutDraft;
  idempotencyKey: string;
  previewUnitPrice: string;
  voucherCode?: string;
};

const ACCESS_TOKEN_KEY = "gobook.accessToken";

export function BookingCheckoutClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const serviceParam = searchParams.get("service");
  const [hydrated, setHydrated] = useState(false);
  const [draft, setDraft] = useState<CheckoutDraft | null>(null);
  const [state, setState] = useState<CheckoutState>({ step: "SUMMARY" });
  const [accessToken, setAccessTokenState] = useState<string | null>(null);
  const [showLogin, setShowLogin] = useState(false);
  const [voucherInput, setVoucherInput] = useState("");
  const [voucherQuote, setVoucherQuote] = useState<VoucherQuote | null>(null);
  const [voucherError, setVoucherError] = useState<string | null>(null);
  const [paymentState, setPaymentState] = useState<CheckoutPaymentState>({
    step: "READY",
  });
  const submitGuard = useRef(false);
  const paymentSubmitGuard = useRef(false);

  const setAccessToken = useCallback((token: string | null) => {
    setAccessTokenState(token);
    if (token) window.sessionStorage.setItem(ACCESS_TOKEN_KEY, token);
    else window.sessionStorage.removeItem(ACCESS_TOKEN_KEY);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const storedDraft = readCheckoutDraft(window.sessionStorage);
      const held = readHeldBooking(window.sessionStorage);
      const token = window.sessionStorage.getItem(ACCESS_TOKEN_KEY);
      setAccessTokenState(token);

      if (held && (!serviceParam || held.serviceSlug === serviceParam)) {
        if (held.booking.voucherCode) setVoucherInput(held.booking.voucherCode);
        setState({ step: "HELD", booking: held.booking, priceChanged: false });
      }
      if (
        storedDraft &&
        (!serviceParam || storedDraft.serviceSlug === serviceParam)
      ) {
        setDraft(storedDraft);
      }
      setHydrated(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [serviceParam]);

  const heldBooking =
    state.step === "HELD" || state.step === "EXPIRED" ? state.booking : null;
  const bookingQuery = useQuery({
    queryKey: ["customer-booking-detail", accessToken, heldBooking?.id],
    enabled: Boolean(heldBooking?.id),
    queryFn: ({ signal }) =>
      getMyBooking(heldBooking!.id, accessToken, setAccessToken, signal),
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  const liveBooking = bookingQuery.data;
  const clockOffset = liveBooking
    ? Date.parse(liveBooking.serverTime) - bookingQuery.dataUpdatedAt
    : 0;
  const bankQr = useBankQrCheckout(
    heldBooking?.id,
    accessToken,
    setAccessToken,
    liveBooking?.bookingStatus === "PENDING_PAYMENT" &&
      liveBooking.paymentSummary?.status === "PENDING" &&
      liveBooking.paymentSummary.attemptStatus === "PENDING",
  );
  const closedPayment = useClosedBookingPayment(
    liveBooking,
    accessToken,
    setAccessToken,
    Boolean(bankQr.receipt),
  );

  const onBankConfirmed = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["customer-bookings"] });
    void queryClient.invalidateQueries({
      queryKey: ["customer-booking-tickets", heldBooking?.id],
    });
  }, [heldBooking?.id, queryClient]);

  const serviceQuery = useQuery({
    queryKey: ["public-service", draft?.serviceSlug],
    queryFn: ({ signal }) => getPublicService(draft!.serviceSlug, signal),
    enabled: Boolean(draft?.serviceSlug),
  });
  const slotsQuery = useQuery({
    queryKey: ["public-slots", draft?.serviceId],
    queryFn: ({ signal }) => listPublicSlots(draft!.serviceId, signal),
    enabled: Boolean(draft?.serviceId),
  });
  const slot = slotsQuery.data?.items.find((item) => item.id === draft?.slotId);

  const holdMutation = useMutation({
    mutationFn: (variables: HoldVariables) =>
      createBookingHold(
        {
          idempotencyKey: variables.idempotencyKey,
          items: [
            {
              slotId: variables.draft.slotId,
              quantity: variables.draft.quantity,
            },
          ],
          ...(variables.voucherCode
            ? { voucherCode: variables.voucherCode }
            : {}),
        },
        accessToken,
        setAccessToken,
      ),
    retry: false,
    onSuccess: (booking, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["customer-bookings"] });
      submitGuard.current = false;
      setPaymentState({ step: "READY" });
      clearHoldAttempt(window.sessionStorage);
      saveHeldBooking(
        { serviceSlug: variables.draft.serviceSlug, booking },
        window.sessionStorage,
      );
      const priceChanged =
        booking.items[0]?.unitPriceAmount !== variables.previewUnitPrice;
      setState({ step: "HELD", booking, priceChanged });
    },
    onError: (error, variables) => {
      submitGuard.current = false;
      const friendly = toFriendlyBookingError(error);
      if (friendly.refetchSlots) {
        void queryClient.invalidateQueries({
          queryKey: ["public-slots", variables.draft.serviceId],
        });
      }
      if (friendly.kind === "AUTH") {
        setAccessToken(null);
        setShowLogin(true);
      }
      setState({ step: "ERROR", error: friendly });
    },
  });

  const voucherMutation = useMutation({
    mutationFn: (code: string) =>
      validateVoucher(
        code,
        [{ slotId: draft!.slotId, quantity: draft!.quantity }],
        accessToken,
        setAccessToken,
      ),
    retry: false,
    onSuccess: (quote) => {
      if (quote.valid) {
        setVoucherQuote(quote);
        setVoucherError(null);
      } else {
        setVoucherQuote(null);
        setVoucherError(voucherReason(quote.reason));
      }
    },
    onError: () => {
      setVoucherQuote(null);
      setVoucherError("Không thể kiểm tra voucher. Vui lòng thử lại.");
    },
  });

  const paymentMutation = useMutation({
    mutationFn: (bookingId: string) =>
      startBookingPayment(bookingId, accessToken, setAccessToken),
    retry: false,
    onSuccess: (result) => {
      if (result.method === "BANK_QR") {
        bankQr.remember(result.receipt);
        void queryClient.invalidateQueries({
          queryKey: ["customer-booking-detail"],
        });
        paymentSubmitGuard.current = false;
        setPaymentState({ step: "READY" });
        return;
      }
      setPaymentState({ step: "REDIRECTING", payment: result.payment });
    },
    onError: (error) => {
      paymentSubmitGuard.current = false;
      const friendly = toFriendlyPaymentError(error);
      if (friendly.expired) {
        setState((current) =>
          current.step === "HELD"
            ? { step: "EXPIRED", booking: current.booking }
            : current,
        );
        return;
      }
      setPaymentState({
        step: "ERROR",
        message: friendly.message,
        retryable: friendly.retryable,
      });
    },
  });

  useEffect(() => {
    if (paymentState.step !== "REDIRECTING") return;

    const timer = window.setTimeout(() => {
      try {
        submitExternalPaymentForm(paymentState.payment);
      } catch {
        paymentSubmitGuard.current = false;
        setPaymentState({
          step: "ERROR",
          message:
            "Dữ liệu chuyển hướng thanh toán không hợp lệ. Vui lòng thử lại sau.",
          retryable: false,
        });
      }
    }, 50);

    return () => window.clearTimeout(timer);
  }, [paymentState]);

  const submitHold = () => {
    if (!draft || !slot || holdMutation.isPending || submitGuard.current)
      return;
    if (!accessToken) {
      setShowLogin(true);
      return;
    }
    if (voucherInput.trim() && !voucherQuote) {
      setVoucherError(
        "Hãy áp dụng voucher hợp lệ hoặc xóa mã trước khi giữ chỗ.",
      );
      return;
    }
    const voucherCode = voucherQuote?.code;
    const attempt = ensureHoldAttempt(
      { ...draft, voucherCode },
      window.sessionStorage,
    );
    submitGuard.current = true;
    setState({ step: "CREATING_HOLD" });
    holdMutation.mutate({
      draft,
      idempotencyKey: attempt.key,
      previewUnitPrice: slot.price.amount,
      voucherCode,
    });
  };

  const submitPayment = (booking: BookingHoldResponse) => {
    const expiresAt = liveBooking ? liveBooking.expiresAt : booking.expiresAt;
    const isExpired =
      !expiresAt || Date.parse(expiresAt) <= Date.now() + clockOffset;
    if (
      paymentSubmitGuard.current ||
      bankQr.loading ||
      bankQr.receipt ||
      !canInitiateSePay({
        bookingStatus: booking.status,
        totalAmount: booking.totalAmount,
        isExpired,
        paymentState,
      })
    ) {
      return;
    }

    paymentSubmitGuard.current = true;
    setPaymentState({ step: "INITIATING_PAYMENT" });
    paymentMutation.mutate(booking.id);
  };

  const updateQuantity = (quantity: number) => {
    if (!draft) return;
    const next = { ...draft, quantity };
    setDraft(next);
    saveCheckoutDraft(next, window.sessionStorage);
    replaceHoldAttempt(next, window.sessionStorage);
    setVoucherQuote(null);
    setVoucherError(null);
    setState({ step: "SUMMARY" });
  };

  const handleExpired = useCallback(() => {
    paymentSubmitGuard.current = false;
    setState((current) =>
      current.step === "HELD"
        ? { step: "EXPIRED", booking: current.booking }
        : current,
    );
  }, []);

  const retryExpired = () => {
    if (!draft) return;
    clearHeldBooking(window.sessionStorage);
    setPaymentState({ step: "READY" });
    setVoucherQuote(null);
    setVoucherError(null);
    replaceHoldAttempt(draft, window.sessionStorage);
    void queryClient.invalidateQueries({
      queryKey: ["public-slots", draft.serviceId],
    });
    setState({ step: "SUMMARY" });
  };

  const chooseAnother = () => {
    if (!draft) return;
    clearHeldBooking(window.sessionStorage);
    clearHoldAttempt(window.sessionStorage);
    clearCheckoutDraft(window.sessionStorage);
    router.push(`/services/${encodeURIComponent(draft.serviceSlug)}`);
  };

  const startFreshAttempt = () => {
    if (!draft) return;
    replaceHoldAttempt(draft, window.sessionStorage);
    setState({ step: "SUMMARY" });
  };

  if (!hydrated) return <CheckoutLoading />;
  if (heldBooking && bankQr.receipt) {
    return (
      <CheckoutShell>
        <BankQrCheckoutPanel
          key={bankQr.receipt.payment.attemptId}
          receipt={bankQr.receipt}
          bookingId={heldBooking.id}
          token={accessToken}
          onToken={setAccessToken}
          onConfirmed={onBankConfirmed}
        />
      </CheckoutShell>
    );
  }
  if (heldBooking && (bookingQuery.isPending || bankQr.loading))
    return <CheckoutLoading />;
  if (heldBooking && (bookingQuery.isError || bankQr.error)) {
    return (
      <CheckoutShell>
        <section className="panel p-6" role="alert">
          <h1 className="text-2xl font-bold">
            Chưa đọc được trạng thái thanh toán
          </h1>
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                void bookingQuery.refetch();
                if (bankQr.error) void bankQr.refetch();
              }}
            >
              Thử lại
            </button>
            <Link
              className="ghost-button"
              href={`/bookings/${encodeURIComponent(heldBooking.id)}`}
            >
              Xem chi tiết đơn
            </Link>
          </div>
        </section>
      </CheckoutShell>
    );
  }
  if (
    liveBooking?.bookingStatus === "CONFIRMED" ||
    liveBooking?.bookingStatus === "CANCELLED"
  ) {
    const confirmed = liveBooking.bookingStatus === "CONFIRMED";
    const href = `/bookings/${encodeURIComponent(liveBooking.id)}${confirmed ? "#tickets" : ""}`;
    return (
      <CheckoutShell>
        <section className="panel p-6" aria-live="polite">
          <h1 className="text-2xl font-bold">
            {confirmed && liveBooking.paymentSummary?.status === "SUCCEEDED"
              ? "Thanh toán thành công"
              : confirmed
                ? "Đặt chỗ đã được xác nhận"
                : "Đặt chỗ đã bị hủy"}
          </h1>
          {closedPayment.reviewRequired && (
            <p className="mt-3 text-sm text-danger">
              <strong>Cần hỗ trợ thanh toán</strong>. Hãy giữ biên lai để đối
              soát.
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            <Link className="primary-button" href={href}>
              {confirmed ? "Xem vé QR" : "Xem chi tiết đơn"}
            </Link>
            {closedPayment.href && (
              <Link className="secondary-button" href={closedPayment.href}>
                Xem kết quả thanh toán
              </Link>
            )}
          </div>
        </section>
      </CheckoutShell>
    );
  }
  if (state.step === "EXPIRED" || liveBooking?.bookingStatus === "EXPIRED") {
    return (
      <CheckoutShell>
        <BookingExpiredState
          onRetry={retryExpired}
          onChooseAnother={chooseAnother}
        />
        {heldBooking && (
          <p className="mt-4 text-sm text-muted">
            {closedPayment.reviewRequired ? (
              <>
                <strong>Cần hỗ trợ thanh toán</strong>. Hãy giữ biên lai để đối
                soát và{" "}
              </>
            ) : (
              "Nếu đã chuyển tiền, hãy giữ biên lai và "
            )}
            <Link
              className="font-semibold text-info"
              href={
                closedPayment.href ??
                `/bookings/${encodeURIComponent(heldBooking.id)}`
              }
            >
              {closedPayment.href
                ? "xem kết quả thanh toán"
                : "kiểm tra chi tiết đơn"}
            </Link>
            .
          </p>
        )}
      </CheckoutShell>
    );
  }
  if (state.step === "HELD") {
    return (
      <CheckoutShell>
        <BookingHeldCard
          booking={
            liveBooking
              ? { ...state.booking, expiresAt: liveBooking.expiresAt }
              : state.booking
          }
          priceChanged={state.priceChanged}
          paymentState={paymentState}
          clockOffset={clockOffset}
          onPay={() => submitPayment(state.booking)}
          onExpired={handleExpired}
        />
      </CheckoutShell>
    );
  }
  if (!draft) {
    return (
      <CheckoutShell>
        <EmptyCheckout />
      </CheckoutShell>
    );
  }
  if (serviceQuery.isPending || slotsQuery.isPending)
    return <CheckoutLoading />;
  if (serviceQuery.isError || slotsQuery.isError) {
    return (
      <CheckoutShell>
        <section
          className="panel mx-auto max-w-xl p-8 text-center"
          role="alert"
        >
          <h1 className="text-2xl font-bold text-ink">
            Không thể tải tóm tắt booking
          </h1>
          <p className="mt-3 text-sm text-muted">
            Vui lòng tải lại dữ liệu trước khi tạo hold.
          </p>
          <button
            type="button"
            className="primary-button mt-6"
            onClick={() => {
              void serviceQuery.refetch();
              void slotsQuery.refetch();
            }}
          >
            Thử lại
          </button>
        </section>
      </CheckoutShell>
    );
  }
  if (!serviceQuery.data || !slot || !isFutureOpenSlot(slot)) {
    return (
      <CheckoutShell>
        <section
          className="panel mx-auto max-w-xl p-8 text-center"
          role="alert"
        >
          <h1 className="text-2xl font-bold text-ink">
            Khung giờ không còn khả dụng
          </h1>
          <p className="mt-3 text-sm text-muted">
            Dữ liệu Slot đã thay đổi. Hãy quay lại và chọn một lịch khác.
          </p>
          <button
            type="button"
            className="primary-button mt-6"
            onClick={chooseAnother}
          >
            Chọn khung giờ khác
          </button>
        </section>
      </CheckoutShell>
    );
  }

  const creating = state.step === "CREATING_HOLD" || holdMutation.isPending;
  const error = state.step === "ERROR" ? state.error : null;

  return (
    <CheckoutShell>
      <div className="mb-7 flex items-center justify-between gap-4">
        <div>
          <p className="eyebrow">Bước 2 / 2</p>
          <p className="mt-2 text-sm text-muted">Xác nhận trước khi giữ chỗ</p>
        </div>
        <button
          type="button"
          className="secondary-button"
          onClick={chooseAnother}
        >
          ← Chọn lại Slot
        </button>
      </div>

      <div className="grid items-start gap-7 lg:grid-cols-[minmax(0,1fr)_340px]">
        <BookingSummary
          service={serviceQuery.data}
          slot={slot}
          quantity={draft.quantity}
        />

        <aside className="panel p-5 lg:sticky lg:top-28">
          <QuantitySelector
            value={draft.quantity}
            max={slot.capacity}
            disabled={creating}
            onChange={updateQuantity}
          />

          <div className="mt-5 border-t border-line/10 pt-5">
            <label htmlFor="voucher-code" className="section-label">
              Mã voucher
            </label>
            <div className="mt-2 flex gap-2">
              <input
                id="voucher-code"
                className="input min-w-0 flex-1"
                value={voucherInput}
                disabled={creating}
                onChange={(event) => {
                  setVoucherInput(event.target.value);
                  setVoucherQuote(null);
                  setVoucherError(null);
                  clearHoldAttempt(window.sessionStorage);
                }}
                placeholder="SALE20"
              />
              <button
                type="button"
                className="secondary-button"
                disabled={
                  creating || voucherMutation.isPending || !voucherInput.trim()
                }
                onClick={() => {
                  if (!accessToken) {
                    setShowLogin(true);
                    return;
                  }
                  voucherMutation.mutate(voucherInput.trim().toUpperCase());
                }}
              >
                {voucherMutation.isPending ? "Đang kiểm tra…" : "Áp dụng"}
              </button>
            </div>
            {voucherError && (
              <p className="mt-2 text-sm text-danger" role="alert">
                {voucherError}
              </p>
            )}
            {voucherQuote && (
              <div className="mt-3 space-y-1 text-sm" role="status">
                <p className="flex justify-between">
                  <span>Tạm tính</span>
                  <span>
                    {formatMoney(
                      voucherQuote.grossSubtotalAmount,
                      slot.price.currency,
                    )}
                  </span>
                </p>
                <p className="flex justify-between text-info">
                  <span>Voucher {voucherQuote.code}</span>
                  <span>
                    -
                    {formatMoney(
                      voucherQuote.discountAmount,
                      slot.price.currency,
                    )}
                  </span>
                </p>
                <p className="flex justify-between font-bold">
                  <span>Tổng dự kiến</span>
                  <span>
                    {formatMoney(
                      voucherQuote.netTotalAmount,
                      slot.price.currency,
                    )}
                  </span>
                </p>
                <p className="text-xs text-muted">
                  Giá và lượt voucher được xác nhận lại khi giữ chỗ.
                </p>
              </div>
            )}
          </div>

          {error && (
            <div
              id="hold-error"
              className="mt-5 rounded-xl border border-danger/30 bg-coral/30 p-4"
              role="alert"
            >
              <p className="text-sm text-danger">{error.message}</p>
              {(error.kind === "CAPACITY" ||
                error.kind === "SLOT_UNAVAILABLE") && (
                <button
                  type="button"
                  className="mt-3 text-sm font-bold text-info"
                  onClick={chooseAnother}
                >
                  Chọn khung giờ khác
                </button>
              )}
              {error.kind === "IDEMPOTENCY" && (
                <button
                  type="button"
                  className="mt-3 text-sm font-bold text-info"
                  onClick={startFreshAttempt}
                >
                  Tạo lần thử mới
                </button>
              )}
            </div>
          )}

          {showLogin || !accessToken ? (
            <LoginPanel
              onSuccess={(token) => {
                setAccessToken(token);
                window.dispatchEvent(new Event("gobook:session"));
                setShowLogin(false);
                setState({ step: "SUMMARY" });
              }}
            />
          ) : (
            <>
              <p className="mt-5 text-xs leading-5 text-muted">
                Khi xác nhận, hệ thống kiểm tra lại lịch, số chỗ còn trống và
                giá.
              </p>
              <button
                type="button"
                className="primary-button mt-5 w-full"
                disabled={creating}
                aria-describedby={error ? "hold-error" : undefined}
                onClick={submitHold}
              >
                {creating
                  ? "Đang tạo hold…"
                  : error?.kind === "NETWORK"
                    ? "Thử lại cùng request"
                    : "Giữ chỗ"}
              </button>
            </>
          )}
        </aside>
      </div>
    </CheckoutShell>
  );
}

function voucherReason(reason: string): string {
  const messages: Record<string, string> = {
    VOUCHER_NOT_FOUND: "Mã voucher không tồn tại.",
    VOUCHER_INACTIVE: "Voucher đã bị vô hiệu hóa.",
    VOUCHER_NOT_STARTED: "Voucher chưa bắt đầu.",
    VOUCHER_EXPIRED: "Voucher đã hết hạn.",
    VOUCHER_MIN_ORDER_NOT_MET: "Đơn hàng chưa đạt mức tối thiểu của voucher.",
    VOUCHER_LIMIT_REACHED: "Voucher đã hết lượt sử dụng.",
    VOUCHER_NO_DISCOUNT: "Voucher không tạo ra mức giảm giá.",
    FREE_CHECKOUT_UNSUPPORTED:
      "Voucher khiến tổng thanh toán bằng 0; hiện chưa hỗ trợ checkout miễn phí.",
  };
  return messages[reason] ?? "Voucher không hợp lệ.";
}

function LoginPanel({ onSuccess }: { onSuccess: (token: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      onSuccess(await login(email, password));
    } catch {
      setError("Không thể đăng nhập. Vui lòng kiểm tra tài khoản khách hàng.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="mt-6 border-t border-line/10 pt-5" onSubmit={submit}>
      <h2 className="font-bold text-ink">Đăng nhập để giữ chỗ</h2>
      <Link href="/register" className="mt-3 inline-block text-sm text-info">
        Chưa có tài khoản? Đăng ký khách hàng
      </Link>
      <label className="mt-4 block">
        <span className="section-label">Email</span>
        <input
          className="input mt-2"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </label>
      <label className="mt-4 block">
        <span className="section-label">Mật khẩu</span>
        <input
          className="input mt-2"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {error && (
        <p className="mt-3 text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        className="primary-button mt-5 w-full"
        disabled={submitting}
      >
        {submitting ? "Đang đăng nhập…" : "Đăng nhập"}
      </button>
    </form>
  );
}

function CheckoutShell({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-[70vh] bg-canvas text-ink">
      <header className="border-b border-line/10 px-5 py-4">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <Link
            href="/services"
            className="text-sm font-bold underline underline-offset-4"
          >
            ← Khám phá trải nghiệm
          </Link>
          <span className="badge bg-mint">Đặt chỗ an toàn</span>
        </div>
      </header>
      <div className="mx-auto max-w-5xl px-5 py-8 sm:py-12">{children}</div>
    </main>
  );
}

function CheckoutLoading() {
  return (
    <CheckoutShell>
      <div className="animate-pulse">
        <div className="h-6 w-44 rounded bg-soft" />
        <div className="mt-8 grid gap-7 lg:grid-cols-[1fr_340px]">
          <div className="h-96 rounded-2xl bg-surface" />
          <div className="h-72 rounded-2xl bg-surface" />
        </div>
      </div>
    </CheckoutShell>
  );
}

function EmptyCheckout() {
  return (
    <section className="panel mx-auto max-w-xl p-8 text-center">
      <h1 className="text-2xl font-bold text-ink">Chưa có Slot được chọn</h1>
      <p className="mt-3 text-sm text-muted">
        Checkout chỉ bắt đầu sau khi bạn chọn một khung giờ từ trang dịch vụ.
      </p>
      <Link href="/services" className="primary-button mt-6 inline-flex">
        Khám phá dịch vụ
      </Link>
    </section>
  );
}
