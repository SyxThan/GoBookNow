import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createBookingHold,
  getBankQrPayment,
  getMyBooking,
  getPaymentResult,
  getPublicService,
  initiateBankQrPayment,
  initiateSePayPayment,
  listPublicSlots,
  validateVoucher,
  type BookingHoldResponse,
  type BankQrPaymentResponse,
  type CustomerBooking,
  type PublicServiceDetail,
  type PublicSlot,
} from "@/lib/api-client";
import {
  replaceHoldAttempt,
  saveCheckoutDraft,
  saveHeldBooking,
  type CheckoutDraft,
} from "@/lib/booking-storage";
import { submitExternalPaymentForm } from "@/lib/payment-form";
import { formatTime } from "@/lib/format";
import { BookingCheckoutClient } from "./booking-checkout-client";

const routerPush = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
  useSearchParams: () => new URLSearchParams("service=massage-60-phut"),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    children: ReactNode;
    href: string;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    createBookingHold: vi.fn(),
    getBankQrPayment: vi.fn(),
    getMyBooking: vi.fn(),
    getPaymentResult: vi.fn(),
    getPublicService: vi.fn(),
    initiateBankQrPayment: vi.fn(),
    initiateSePayPayment: vi.fn(),
    listPublicSlots: vi.fn(),
    login: vi.fn(),
    validateVoucher: vi.fn(),
  };
});

vi.mock("@/lib/payment-form", () => ({
  submitExternalPaymentForm: vi.fn(),
}));

const draft: CheckoutDraft = {
  serviceId: "service-a",
  serviceSlug: "massage-60-phut",
  slotId: "slot-a",
  quantity: 2,
};

const slot: PublicSlot = {
  id: draft.slotId,
  startAt: "2099-10-03T02:00:00.000Z",
  endAt: "2099-10-03T03:00:00.000Z",
  capacity: 10,
  status: "OPEN",
  price: { amount: "100000", currency: "VND", source: "SERVICE" },
};

const service: PublicServiceDetail = {
  id: draft.serviceId,
  kind: "SERVICE",
  title: "Massage 60 phút",
  slug: draft.serviceSlug,
  summary: null,
  description: null,
  thumbnailUrl: null,
  priceAmount: "100000",
  currency: "VND",
  durationMinutes: 60,
  status: "PUBLISHED",
  category: { id: "cat", code: "SPA", name: "Spa", slug: "spa" },
  vendor: {
    id: "vendor",
    displayName: "An Spa",
    slug: "an-spa",
    province: "Hà Nội",
    district: "Ba Đình",
    ward: null,
  },
  images: [],
};

const booking: BookingHoldResponse = {
  id: "booking-a",
  bookingCode: "GBK-TEST",
  status: "PENDING_PAYMENT",
  currency: "VND",
  subtotalAmount: "240000",
  totalAmount: "240000",
  expiresAt: "2099-10-03T03:10:00.000Z",
  items: [
    {
      id: "item-a",
      serviceId: service.id,
      slotId: slot.id,
      serviceTitle: service.title,
      startAt: slot.startAt,
      endAt: slot.endAt,
      quantity: 2,
      unitPriceAmount: "120000",
      subtotalAmount: "240000",
      pricingSource: "SLOT",
      reservation: {
        id: "reservation-a",
        status: "HELD",
        expiresAt: "2099-10-03T03:10:00.000Z",
      },
    },
  ],
};

const bankPayment: BankQrPaymentResponse = {
  method: "BANK_QR",
  paymentId: "payment-a",
  attemptId: "attempt-a",
  amount: "240000",
  currency: "VND",
  bankAccount: {
    bankCode: "TPBank",
    accountNumber: "0000000001",
    accountName: "GoBook Test",
  },
  transferContent: "GBQ0123456789ABCDEF0123",
  qrUrl:
    "https://vietqr.app/img?acc=0000000001&bank=TPBank&amount=240000&des=GBQ0123456789ABCDEF0123",
  serverTime: "2001-01-01T00:00:00.000Z",
  expiresAt: "2001-01-01T00:02:00.000Z",
};

function bookingDetail(
  overrides: Partial<CustomerBooking> = {},
): CustomerBooking {
  return {
    id: booking.id,
    bookingCode: booking.bookingCode,
    bookingStatus: "PENDING_PAYMENT",
    displayStatus: "WAITING_PAYMENT",
    createdAt: new Date().toISOString(),
    expiresAt: booking.expiresAt,
    serverTime: new Date().toISOString(),
    confirmedAt: null,
    subtotalAmount: booking.subtotalAmount,
    voucherDiscountAmount: "0",
    totalAmount: booking.totalAmount,
    currency: "VND",
    canInitiatePayment: true,
    ticketCount: 0,
    paymentSummary: null,
    items: [],
    refunds: [],
    ...overrides,
  };
}

const pendingPayment = {
  id: bankPayment.paymentId,
  status: "PENDING",
  amount: bankPayment.amount,
  currency: bankPayment.currency,
  booking: { id: booking.id, status: "PENDING_PAYMENT" },
  expiresAt: bankPayment.expiresAt,
} as const;

function renderCheckout() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BookingCheckoutClient />
    </QueryClientProvider>,
  );
}

describe("BookingCheckoutClient hold behavior", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    routerPush.mockReset();
    vi.mocked(createBookingHold).mockReset();
    vi.mocked(getBankQrPayment).mockReset();
    vi.mocked(getMyBooking).mockReset();
    vi.mocked(getPaymentResult).mockReset();
    vi.mocked(getPublicService).mockReset();
    vi.mocked(initiateBankQrPayment).mockReset();
    vi.mocked(initiateSePayPayment).mockReset();
    vi.mocked(listPublicSlots).mockReset();
    vi.mocked(validateVoucher).mockReset();
    vi.mocked(submitExternalPaymentForm).mockReset();
    saveCheckoutDraft(draft, window.sessionStorage);
    replaceHoldAttempt(draft, window.sessionStorage, () => "stable-key");
    window.sessionStorage.setItem("gobook.accessToken", "customer-token");
    vi.mocked(getMyBooking).mockImplementation(async () => bookingDetail());
    vi.mocked(getBankQrPayment).mockRejectedValue(
      new ApiError(404, "No attempt", "BANK_QR_ATTEMPT_NOT_FOUND"),
    );
    vi.mocked(initiateBankQrPayment).mockRejectedValue(
      new ApiError(409, "Disabled", "BANK_QR_DISABLED"),
    );
    vi.mocked(getPaymentResult).mockResolvedValue(pendingPayment);
    vi.mocked(getPublicService).mockResolvedValue(service);
    vi.mocked(listPublicSlots).mockResolvedValue({
      items: [slot],
      page: 1,
      limit: 100,
      total: 1,
      totalPages: 1,
    });
  });

  it("prevents duplicate clicks while the hold request is pending", async () => {
    let resolveHold: (value: BookingHoldResponse) => void = () => undefined;
    vi.mocked(createBookingHold).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHold = resolve;
        }),
    );
    renderCheckout();

    const button = await screen.findByRole("button", { name: "Giữ chỗ" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(createBookingHold).toHaveBeenCalledTimes(1));

    resolveHold(booking);
    expect(await screen.findByText("GBK-TEST")).toBeVisible();
  });

  it("previews a voucher before hold, sends only the code, and shows immutable net pricing", async () => {
    vi.mocked(validateVoucher).mockResolvedValue({
      valid: true,
      reason: "VALID",
      code: "SALE20",
      type: "PERCENTAGE",
      grossSubtotalAmount: "200000",
      discountAmount: "40000",
      netTotalAmount: "160000",
    });
    vi.mocked(createBookingHold).mockResolvedValue({
      ...booking,
      subtotalAmount: "200000",
      voucherCode: "SALE20",
      voucherDiscountAmount: "40000",
      totalAmount: "160000",
    });
    renderCheckout();
    fireEvent.change(await screen.findByLabelText("Mã voucher"), {
      target: { value: "sale20" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Áp dụng" }));
    expect(await screen.findByText("Voucher SALE20")).toBeVisible();
    expect(screen.getByText("160.000 ₫")).toBeVisible();
    expect(createBookingHold).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Giữ chỗ" }));
    await waitFor(() => expect(createBookingHold).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createBookingHold).mock.calls[0]?.[0]).toMatchObject({
      voucherCode: "SALE20",
      items: [{ slotId: "slot-a", quantity: 2 }],
    });
    expect(await screen.findByText("GBK-TEST")).toBeVisible();
    expect(screen.getAllByText("160.000 ₫").length).toBeGreaterThan(0);
  });

  it("reports invalid preview and a usage limit reached after a valid preview", async () => {
    vi.mocked(validateVoucher)
      .mockResolvedValueOnce({
        valid: false,
        reason: "VOUCHER_MIN_ORDER_NOT_MET",
        code: "SALE20",
        grossSubtotalAmount: "200000",
        discountAmount: "0",
        netTotalAmount: "200000",
      })
      .mockResolvedValueOnce({
        valid: true,
        reason: "VALID",
        code: "SALE20",
        grossSubtotalAmount: "200000",
        discountAmount: "40000",
        netTotalAmount: "160000",
      });
    vi.mocked(createBookingHold).mockRejectedValueOnce(
      new ApiError(409, "limit", "VOUCHER_LIMIT_REACHED"),
    );
    renderCheckout();
    fireEvent.change(await screen.findByLabelText("Mã voucher"), {
      target: { value: "SALE20" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Áp dụng" }));
    expect(
      await screen.findByText("Đơn hàng chưa đạt mức tối thiểu của voucher."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Áp dụng" }));
    expect(await screen.findByText("Voucher SALE20")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Giữ chỗ" }));
    expect(
      await screen.findByText("Voucher đã hết lượt sử dụng."),
    ).toBeVisible();
  });

  it("restores an immutable discounted hold after page refresh without requoting", async () => {
    saveHeldBooking(
      {
        serviceSlug: draft.serviceSlug,
        booking: {
          ...booking,
          subtotalAmount: "200000",
          voucherCode: "SALE20",
          voucherDiscountAmount: "40000",
          totalAmount: "160000",
        },
      },
      window.sessionStorage,
    );
    renderCheckout();
    expect(await screen.findByText("GBK-TEST")).toBeVisible();
    expect(screen.getByText("Voucher SALE20")).toBeVisible();
    expect(screen.getAllByText("160.000 ₫").length).toBeGreaterThan(0);
    expect(validateVoucher).not.toHaveBeenCalled();
    expect(createBookingHold).not.toHaveBeenCalled();
  });

  it("retries a network failure with the same Idempotency-Key", async () => {
    vi.mocked(createBookingHold)
      .mockRejectedValueOnce(new TypeError("connection dropped"))
      .mockResolvedValueOnce(booking);
    renderCheckout();

    fireEvent.click(await screen.findByRole("button", { name: "Giữ chỗ" }));
    const retry = await screen.findByRole("button", {
      name: "Thử lại cùng request",
    });
    fireEvent.click(retry);
    expect(await screen.findByText("GBK-TEST")).toBeVisible();

    expect(createBookingHold).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createBookingHold).mock.calls[0]?.[0].idempotencyKey).toBe(
      "stable-key",
    );
    expect(vi.mocked(createBookingHold).mock.calls[1]?.[0].idempotencyKey).toBe(
      "stable-key",
    );
  });

  it("shows a friendly capacity error and refetches Slots", async () => {
    vi.mocked(createBookingHold).mockRejectedValueOnce(
      new ApiError(409, "raw database conflict", "INSUFFICIENT_CAPACITY"),
    );
    renderCheckout();

    fireEvent.click(await screen.findByRole("button", { name: "Giữ chỗ" }));
    expect(
      await screen.findByText("Không còn đủ chỗ cho số lượng bạn chọn."),
    ).toBeVisible();
    await waitFor(() => expect(listPublicSlots).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByText("Booking của bạn đang được giữ tạm thời."),
    ).toBeNull();
  });

  it("renders snapshot checkout and submits one SePay POST-form contract", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(initiateSePayPayment).mockResolvedValue({
      paymentId: "payment-a",
      attemptId: "attempt-a",
      provider: "SEPAY",
      status: "PENDING",
      amount: "240000",
      currency: "VND",
      merchantReference: "GBKABC",
      paymentUrl: "https://pay-sandbox.sepay.vn/v1/checkout/init",
      method: "POST",
      formFields: {
        order_amount: "240000",
        signature: "signed-value",
      },
      expiresAt: booking.expiresAt!,
    });
    renderCheckout();

    expect(await screen.findByText("120.000 ₫")).toBeVisible();
    expect(screen.getAllByText("240.000 ₫").length).toBeGreaterThan(0);
    expect(screen.getByText("Massage 60 phút")).toBeVisible();
    expect(
      screen.getByText(
        `${formatTime(booking.items[0]!.startAt)} – ${formatTime(
          booking.items[0]!.endAt,
        )}`,
      ),
    ).toBeVisible();

    const pay = screen.getByRole("button", { name: "Thanh toán với SePay" });
    fireEvent.click(pay);
    fireEvent.click(pay);

    await waitFor(() => expect(initiateSePayPayment).toHaveBeenCalledTimes(1));
    expect(initiateSePayPayment).toHaveBeenCalledWith(
      booking.id,
      "customer-token",
      expect.any(Function),
    );
    await waitFor(() =>
      expect(submitExternalPaymentForm).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "payment-a", method: "POST" }),
      ),
    );
  });

  it("allows a safe retry after an ambiguous initiation network failure", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(initiateSePayPayment)
      .mockRejectedValueOnce(new TypeError("timeout"))
      .mockResolvedValueOnce({
        paymentId: "backend-controlled-payment",
        attemptId: "backend-controlled-attempt",
        provider: "SEPAY",
        status: "PENDING",
        amount: booking.totalAmount,
        currency: booking.currency,
        merchantReference: "GBKREUSED",
        paymentUrl: "https://pay.sepay.vn/v1/checkout/init",
        method: "POST",
        formFields: { signature: "signed-value" },
        expiresAt: booking.expiresAt!,
      });
    renderCheckout();

    fireEvent.click(
      await screen.findByRole("button", { name: "Thanh toán với SePay" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Thử thanh toán lại" }),
    );

    await waitFor(() => expect(initiateSePayPayment).toHaveBeenCalledTimes(2));
    expect(vi.mocked(initiateSePayPayment).mock.calls[0]?.[0]).toBe(booking.id);
    expect(vi.mocked(initiateSePayPayment).mock.calls[1]?.[0]).toBe(booking.id);
  });

  it("shows the dedicated SePay unavailable message", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(initiateSePayPayment).mockRejectedValueOnce(
      new ApiError(503, "provider internal details", "SEPAY_UNAVAILABLE"),
    );
    renderCheckout();

    fireEvent.click(
      await screen.findByRole("button", { name: "Thanh toán với SePay" }),
    );
    expect(
      await screen.findByText(
        "SePay hiện tạm thời không khả dụng. Vui lòng thử lại sau.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("provider internal details")).toBeNull();
  });

  it("displays the backend QR with server time and waits for authoritative confirmation", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(initiateBankQrPayment).mockResolvedValue(bankPayment);
    renderCheckout();

    fireEvent.click(
      await screen.findByRole("button", { name: "Thanh toán với SePay" }),
    );

    expect(
      await screen.findByRole("img", { name: "Mã VietQR thanh toán" }),
    ).toHaveAttribute("src", bankPayment.qrUrl);
    expect(screen.getByText(bankPayment.transferContent)).toBeVisible();
    expect(
      screen.getByLabelText("Thời gian thanh toán còn 2 phút 0 giây"),
    ).toBeVisible();
    expect(screen.queryByText("Thanh toán thành công")).toBeNull();
    expect(initiateSePayPayment).not.toHaveBeenCalled();
    expect(submitExternalPaymentForm).not.toHaveBeenCalled();

    vi.mocked(getPaymentResult).mockResolvedValue({
      ...pendingPayment,
      status: "SUCCEEDED",
      booking: { id: booking.id, status: "CONFIRMED" },
    });
    const refresh = await screen.findByRole("button", {
      name: "Kiểm tra thanh toán",
    });
    fireEvent.click(refresh);

    expect(
      await screen.findByRole("heading", { name: "Thanh toán thành công" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Xem vé QR" })).toHaveAttribute(
      "href",
      `/bookings/${booking.id}#tickets`,
    );
  });

  it("restores an existing QR through GET without a payment mutation", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(getMyBooking).mockResolvedValue(
      bookingDetail({
        paymentSummary: {
          paymentId: bankPayment.paymentId,
          status: "PENDING",
          amount: bankPayment.amount,
          currency: "VND",
          attemptStatus: "PENDING",
          merchantReference: bankPayment.transferContent,
        },
      }),
    );
    vi.mocked(getBankQrPayment).mockResolvedValue(bankPayment);
    renderCheckout();

    expect(
      await screen.findByRole("heading", { name: "Thanh toán bằng VietQR" }),
    ).toBeVisible();
    expect(getBankQrPayment).toHaveBeenCalledWith(
      booking.id,
      "customer-token",
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(initiateBankQrPayment).not.toHaveBeenCalled();
    expect(initiateSePayPayment).not.toHaveBeenCalled();
  });

  it("keeps ambiguous Bank QR initiation errors in the page rather than opening Hosted Checkout", async () => {
    saveHeldBooking(
      { serviceSlug: draft.serviceSlug, booking },
      window.sessionStorage,
    );
    vi.mocked(initiateBankQrPayment).mockRejectedValue(
      new TypeError("connection dropped"),
    );
    renderCheckout();

    fireEvent.click(
      await screen.findByRole("button", { name: "Thanh toán với SePay" }),
    );

    expect(
      await screen.findByRole("button", { name: "Thử thanh toán lại" }),
    ).toBeVisible();
    expect(initiateSePayPayment).not.toHaveBeenCalled();
    expect(submitExternalPaymentForm).not.toHaveBeenCalled();
  });
});
