import { apiRequest } from "./api-client";

export const bankTransactionStatuses = [
  "RECEIVED",
  "MATCHED",
  "UNMATCHED",
  "AMOUNT_MISMATCH",
  "WRONG_DIRECTION",
  "WRONG_ACCOUNT",
  "LATE_PAYMENT",
  "MANUAL_REVIEW",
] as const;

export type BankTransactionStatus = (typeof bankTransactionStatuses)[number];
export type AdminFinanceSession = {
  token: string | null;
  onToken: (token: string | null) => void;
};

export type BankTransaction = {
  id: string;
  provider: "SEPAY";
  providerTransactionId: string;
  direction: "IN" | "OUT";
  bankCode: string;
  accountNumberMasked: string;
  subAccountMasked: string | null;
  amount: string;
  currency: string;
  bankReference: string | null;
  paymentCode: string | null;
  status: BankTransactionStatus;
  matchingReason: string | null;
  matchedAttemptId: string | null;
  appliedPaymentId: string | null;
  transactedAt: string;
  receivedAt: string;
  processedAt: string | null;
  conflictCount: number;
  resolvedAt: string | null;
};

export type RefundSource = "PAYMENT" | "BANK_TRANSACTION";
export type RefundStatus = "PENDING" | "SUCCEEDED" | "CANCELLED";
export type AdminRefund = {
  id: string;
  source: RefundSource;
  paymentId: string | null;
  bankTransactionId: string | null;
  status: RefundStatus;
  kind: "FULL" | "PARTIAL";
  reason: string;
  reasonNote: string | null;
  amount: string;
  currency: string;
  requestedAt: string;
  approvedAt: string | null;
  approvedByUserId: string | null;
  succeededAt: string | null;
  executedByUserId: string | null;
  transferReference: string | null;
  evidenceNote: string | null;
  cancelledAt: string | null;
};

export type BankTransactionDetail = BankTransaction & {
  canMatch: boolean;
  canResolve: boolean;
  transferReferences: string[];
  conflicts: {
    receivedAt: string;
    direction: "IN" | "OUT";
    amount: string;
    currency: string;
  }[];
  audit: {
    id: string;
    action: string;
    actorUserId: string | null;
    reason: string | null;
    createdAt: string;
  }[];
  refunds: Pick<
    AdminRefund,
    "id" | "status" | "amount" | "currency" | "approvedAt"
  >[];
};

type PageInfo = {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export type BankTransactionFilters = {
  status?: BankTransactionStatus;
  search?: string;
  page: number;
};
export type AdminRefundFilters = {
  source: RefundSource;
  status?: RefundStatus;
  page: number;
};
export type BankTransactionList = PageInfo & { data: BankTransaction[] };
export type AdminRefundList = PageInfo & { items: AdminRefund[] };

const bankTransactionsPath = "/admin/bank-transactions";
const refundsPath = "/admin/refunds";

function request<T>(
  session: AdminFinanceSession,
  path: string,
  init: RequestInit,
) {
  return apiRequest<T>(
    path,
    { ...init, cache: "no-store" },
    session.token,
    session.onToken,
  );
}

function bankTransactionPath(id: string) {
  return `${bankTransactionsPath}/${encodeURIComponent(id)}`;
}

export function getBankTransactions(
  filters: BankTransactionFilters,
  session: AdminFinanceSession,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    page: String(filters.page),
    limit: "20",
  });
  if (filters.status) query.set("status", filters.status);
  if (filters.search) query.set("search", filters.search);
  return request<BankTransactionList>(
    session,
    `${bankTransactionsPath}?${query}`,
    { method: "GET", signal },
  );
}

export function getBankTransaction(
  id: string,
  session: AdminFinanceSession,
  signal?: AbortSignal,
) {
  return request<BankTransactionDetail>(session, bankTransactionPath(id), {
    method: "GET",
    signal,
  });
}

export function matchBankTransaction(
  id: string,
  input: { attemptId: string; reason: string },
  session: AdminFinanceSession,
) {
  return request<BankTransactionDetail>(
    session,
    `${bankTransactionPath(id)}/match`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function resolveBankTransaction(
  id: string,
  reason: string,
  session: AdminFinanceSession,
) {
  return request<BankTransactionDetail>(
    session,
    `${bankTransactionPath(id)}/resolve`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );
}

export function createBankRefund(
  id: string,
  input: { amount: string; reasonNote?: string },
  idempotencyKey: string,
  session: AdminFinanceSession,
) {
  return request<AdminRefund>(session, `${bankTransactionPath(id)}/refunds`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
  });
}

export function getAdminRefunds(
  filters: AdminRefundFilters,
  session: AdminFinanceSession,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    source: filters.source,
    page: String(filters.page),
    limit: "20",
  });
  if (filters.status) query.set("status", filters.status);
  return request<AdminRefundList>(session, `${refundsPath}?${query}`, {
    method: "GET",
    signal,
  });
}

export function getAdminRefund(
  id: string,
  source: RefundSource,
  session: AdminFinanceSession,
  signal?: AbortSignal,
) {
  return request<AdminRefund>(
    session,
    `${refundsPath}/${encodeURIComponent(id)}?source=${source}`,
    { method: "GET", signal },
  );
}

export function approveAdminRefund(
  id: string,
  source: RefundSource,
  session: AdminFinanceSession,
) {
  return request<AdminRefund>(
    session,
    `${refundsPath}/${encodeURIComponent(id)}/approve?source=${source}`,
    { method: "POST" },
  );
}

export function completeAdminRefund(
  id: string,
  source: RefundSource,
  input: { transferReference: string; evidenceNote?: string },
  session: AdminFinanceSession,
) {
  return request<AdminRefund>(
    session,
    `${refundsPath}/${encodeURIComponent(id)}/complete?source=${source}`,
    { method: "POST", body: JSON.stringify(input) },
  );
}
