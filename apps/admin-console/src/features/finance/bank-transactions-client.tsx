"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePortalSession } from "@gobook/auth/use-session";
import {
  bankTransactionStatuses,
  getBankTransactions,
  type BankTransactionStatus,
} from "@gobook/api-client/bank-reconciliation";
import { formatMoney } from "@gobook/api-client/format";
import { Button, EmptyState, PageHeading } from "@gobook/ui/primitives";
import {
  bankStatusLabels,
  financeDate,
  FinancePagination,
  FinanceQueryState,
} from "./finance-ui";

export function BankTransactionsClient() {
  const session = usePortalSession();
  const [draftSearch, setDraftSearch] = useState("");
  const [draftStatus, setDraftStatus] = useState<BankTransactionStatus | "">(
    "",
  );
  const [filters, setFilters] = useState<{
    search: string;
    status: BankTransactionStatus | "";
    page: number;
  }>({ search: "", status: "", page: 1 });
  const query = useQuery({
    queryKey: ["admin-bank-transactions", "list", session.token, filters],
    enabled: session.ready && Boolean(session.token),
    queryFn: ({ signal }) =>
      getBankTransactions(
        { ...filters, status: filters.status || undefined },
        session,
        signal,
      ),
    retry: false,
  });
  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFilters({ search: draftSearch.trim(), status: draftStatus, page: 1 });
  }

  return (
    <main className="page-wrap">
      <PageHeading eyebrow="Tài chính" title="Đối soát Bank QR">
        Kiểm tra giao dịch ngân hàng và xử lý các khoản cần đối soát.
      </PageHeading>
      <form
        onSubmit={applyFilters}
        className="panel mb-6 grid gap-4 p-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
      >
        <label className="text-sm font-semibold">
          Mã giao dịch hoặc mã chuyển khoản
          <input
            className="input mt-2"
            type="search"
            maxLength={128}
            value={draftSearch}
            onChange={(event) => setDraftSearch(event.target.value)}
          />
        </label>
        <label className="text-sm font-semibold">
          Trạng thái đối soát
          <select
            className="input mt-2"
            value={draftStatus}
            onChange={(event) =>
              setDraftStatus(event.target.value as BankTransactionStatus | "")
            }
          >
            <option value="">Tất cả trạng thái</option>
            {bankTransactionStatuses.map((status) => (
              <option key={status} value={status}>
                {bankStatusLabels[status]}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="secondary">
          Áp dụng bộ lọc
        </Button>
      </form>
      <FinanceQueryState query={query}>
        {query.data &&
          (query.data.data.length ? (
            <section
              className="panel overflow-hidden"
              aria-label="Danh sách giao dịch ngân hàng"
            >
              <div
                className="overflow-x-auto focus-visible:outline"
                role="region"
                aria-label="Bảng giao dịch cuộn ngang"
                tabIndex={0}
              >
                <table className="w-full min-w-[42rem] text-left text-sm">
                  <thead className="bg-soft">
                    <tr>
                      {[
                        "Giao dịch",
                        "Tài khoản",
                        "Số tiền",
                        "Trạng thái",
                        "Thời điểm",
                      ].map((label) => (
                        <th key={label} scope="col" className="px-4 py-3">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/20">
                    {query.data.data.map((row) => (
                      <tr key={row.id}>
                        <td className="max-w-40 break-all px-4 py-4 align-top">
                          <Link
                            className="font-semibold text-info underline"
                            href={`/bank-reconciliation/${encodeURIComponent(row.id)}`}
                          >
                            {row.providerTransactionId}
                          </Link>
                        </td>
                        <td className="px-4 py-4 align-top">
                          {row.bankCode} · {row.accountNumberMasked}
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 align-top font-semibold">
                          {formatMoney(row.amount, row.currency)}
                          <span className="block text-muted">
                            {row.direction === "IN" ? "Tiền vào" : "Tiền ra"}
                          </span>
                        </td>
                        <td className="px-4 py-4 align-top">
                          {bankStatusLabels[row.status]}
                          {row.resolvedAt && (
                            <span className="block text-muted">Đã xử lý</span>
                          )}
                          {row.conflictCount > 0 && (
                            <span className="block text-muted">
                              {row.conflictCount} xung đột
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-4 align-top">
                          {financeDate(row.transactedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : (
            <EmptyState title="Chưa có giao dịch phù hợp">
              Hãy thử điều chỉnh bộ lọc.
            </EmptyState>
          ))}
        {query.data && (
          <FinancePagination
            page={filters.page}
            totalPages={query.data.totalPages}
            onPage={(page) => setFilters({ ...filters, page })}
          />
        )}
      </FinanceQueryState>
    </main>
  );
}
