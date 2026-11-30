import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AdminRefund,
  BankTransactionDetail,
} from "@gobook/api-client/bank-reconciliation";
import { BankTransactionDetailClient } from "./bank-transaction-detail-client";
import { BankTransactionsClient } from "./bank-transactions-client";
import { RefundDetailClient } from "./refund-detail-client";

const now = "2026-11-30T02:00:00.000Z";
const bankTransaction: BankTransactionDetail = {
  id: "bank-transaction",
  provider: "SEPAY",
  providerTransactionId: "9007199254740993",
  direction: "IN",
  bankCode: "TPBank",
  accountNumberMasked: "****6789",
  subAccountMasked: null,
  amount: "120000",
  currency: "VND",
  bankReference: null,
  paymentCode: null,
  status: "UNMATCHED",
  matchingReason: null,
  matchedAttemptId: null,
  appliedPaymentId: null,
  transactedAt: now,
  receivedAt: now,
  processedAt: null,
  conflictCount: 0,
  resolvedAt: null,
  canMatch: true,
  canResolve: true,
  transferReferences: [],
  conflicts: [],
  audit: [],
  refunds: [],
};

const pendingRefund: AdminRefund = {
  id: "refund",
  source: "BANK_TRANSACTION",
  paymentId: null,
  bankTransactionId: bankTransaction.id,
  status: "PENDING",
  kind: "PARTIAL",
  reason: "ADMIN_RECONCILIATION",
  reasonNote: null,
  amount: "10000",
  currency: "VND",
  requestedAt: now,
  approvedAt: null,
  approvedByUserId: null,
  succeededAt: null,
  executedByUserId: null,
  transferReference: null,
  evidenceNote: null,
  cancelledAt: null,
};

function mount(child: ReactNode) {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>{child}</QueryClientProvider>);
}

function submit(name: string) {
  fireEvent.submit(screen.getByRole("button", { name }).closest("form")!);
}

const request =
  vi.fn<(url: string, options: RequestInit) => Promise<Response>>();

beforeEach(() => {
  sessionStorage.setItem("gobook.accessToken", "unit-only");
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("Admin Bank QR reconciliation", () => {
  it("requests a private authenticated page, renders masked data, and submits trimmed filters", async () => {
    request.mockImplementation(async () =>
      Response.json({
        data: [bankTransaction],
        total: 1,
        page: 1,
        limit: 20,
        totalPages: 1,
      }),
    );
    mount(<BankTransactionsClient />);
    expect(await screen.findByText("TPBank · ****6789")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "9007199254740993" }),
    ).toHaveAttribute("href", "/bank-reconciliation/bank-transaction");
    const [, options] = request.mock.calls[0];
    expect(options.cache).toBe("no-store");
    expect(new Headers(options.headers).get("authorization")).toBe(
      "Bearer unit-only",
    );

    fireEvent.change(
      screen.getByLabelText("Mã giao dịch hoặc mã chuyển khoản"),
      {
        target: { value: "  9007199254740993  " },
      },
    );
    fireEvent.change(screen.getByLabelText("Trạng thái đối soát"), {
      target: { value: "UNMATCHED" },
    });
    submit("Áp dụng bộ lọc");
    await waitFor(() => {
      const url = new URL(request.mock.calls.at(-1)![0]);
      expect(url.pathname).toBe("/api/v1/admin/bank-transactions");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        page: "1",
        limit: "20",
        status: "UNMATCHED",
        search: "9007199254740993",
      });
    });
  });

  it("submits a manual match with trimmed reason and hides actions when ineligible", async () => {
    const attemptId = "28181f59-cfcb-4d1e-b668-c9855158abc2";
    let detail = bankTransaction;
    request.mockImplementation(async (url, options) => {
      if (url.endsWith("/match")) {
        expect(options.method).toBe("POST");
        expect(JSON.parse(String(options.body))).toEqual({
          attemptId,
          reason: "Đã kiểm tra chứng từ",
        });
        detail = {
          ...detail,
          status: "MATCHED",
          matchedAttemptId: attemptId,
          canMatch: false,
          canResolve: false,
          appliedPaymentId: "payment",
        };
      }
      return Response.json(detail);
    });
    mount(<BankTransactionDetailClient id={bankTransaction.id} />);
    fireEvent.change(await screen.findByLabelText(/Mã Attempt/), {
      target: { value: attemptId },
    });
    fireEvent.change(screen.getByLabelText("Lý do khớp"), {
      target: { value: "  Đã kiểm tra chứng từ  " },
    });
    submit("Khớp giao dịch");
    expect(await screen.findByText("Đã khớp giao dịch.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Khớp giao dịch" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Tạo yêu cầu hoàn" }),
    ).toBeNull();
  });

  it("keeps financial actions hidden for delivery conflicts and records the resolution reason", async () => {
    let detail: BankTransactionDetail = {
      ...bankTransaction,
      conflictCount: 1,
      conflicts: [
        { receivedAt: now, direction: "IN", amount: "121000", currency: "VND" },
      ],
    };
    request.mockImplementation(async (url, options) => {
      if (url.endsWith("/resolve")) {
        expect(options.method).toBe("POST");
        expect(JSON.parse(String(options.body))).toEqual({
          reason: "Đã đối soát sao kê",
        });
        detail = { ...detail, resolvedAt: now, canResolve: false };
      }
      return Response.json(detail);
    });
    mount(<BankTransactionDetailClient id={bankTransaction.id} />);
    const reason = await screen.findByLabelText("Lý do xử lý");
    expect(screen.queryByRole("button", { name: "Khớp giao dịch" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Tạo yêu cầu hoàn" }),
    ).toBeNull();
    fireEvent.change(reason, { target: { value: "  Đã đối soát sao kê  " } });
    submit("Lưu kết quả xử lý");
    expect(
      await screen.findByText("Đã đánh dấu xử lý và lưu lý do."),
    ).toBeVisible();
  });

  it("reuses the idempotency key when retrying the same bank refund intent", async () => {
    const keys: (string | null)[] = [];
    request.mockImplementation(async (url, options) => {
      if (url.endsWith("/refunds")) {
        keys.push(new Headers(options.headers).get("idempotency-key"));
        expect(JSON.parse(String(options.body))).toEqual({ amount: "10000" });
        if (keys.length === 1) {
          return Response.json(
            { code: "REFUND_AMOUNT_EXCEEDS_REMAINING" },
            { status: 409 },
          );
        }
        return Response.json(pendingRefund, { status: 201 });
      }
      return Response.json(bankTransaction);
    });
    mount(<BankTransactionDetailClient id={bankTransaction.id} />);
    fireEvent.change(await screen.findByLabelText(/Số tiền hoàn/), {
      target: { value: "10000" },
    });
    submit("Tạo yêu cầu hoàn");
    expect(await screen.findByRole("alert")).toHaveTextContent(/số tiền/i);
    submit("Tạo yêu cầu hoàn");
    expect(
      await screen.findByText("Đã tạo yêu cầu hoàn tiền để duyệt."),
    ).toBeVisible();
    expect(keys).toEqual([expect.any(String), keys[0]]);
  });

  it("keeps approval pending and records a completed refund only after transfer evidence", async () => {
    let refund = pendingRefund;
    request.mockImplementation(async (url, options) => {
      if (url.endsWith("/approve?source=BANK_TRANSACTION")) {
        expect(options.method).toBe("POST");
        expect(options.body).toBeUndefined();
        refund = { ...refund, approvedAt: now, approvedByUserId: "reviewer" };
      }
      if (url.endsWith("/complete?source=BANK_TRANSACTION")) {
        expect(options.method).toBe("POST");
        expect(JSON.parse(String(options.body))).toEqual({
          transferReference: "BANK-EXAMPLE-01",
          evidenceNote: "Đã đối chiếu",
        });
        refund = {
          ...refund,
          status: "SUCCEEDED",
          succeededAt: now,
          transferReference: "BANK-EXAMPLE-01",
        };
      }
      return Response.json(refund);
    });
    mount(
      <RefundDetailClient id={pendingRefund.id} source="BANK_TRANSACTION" />,
    );
    const approve = await screen.findByRole("button", {
      name: "Duyệt hoàn tiền",
    });
    expect(
      screen.queryByRole("button", { name: "Ghi nhận hoàn tiền" }),
    ).toBeNull();
    fireEvent.click(approve);
    const evidence = await screen.findByLabelText("Mã chuyển khoản ngân hàng");
    expect(screen.queryByText("Đã hoàn tiền")).toBeNull();
    fireEvent.change(evidence, { target: { value: "  BANK-EXAMPLE-01  " } });
    fireEvent.change(screen.getByLabelText("Ghi chú chứng từ (tùy chọn)"), {
      target: { value: "  Đã đối chiếu  " },
    });
    submit("Ghi nhận hoàn tiền");
    expect(await screen.findByText("Đã hoàn tiền")).toBeVisible();
    expect(screen.getByText("BANK-EXAMPLE-01")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Ghi nhận hoàn tiền" }),
    ).toBeNull();
  });
});
