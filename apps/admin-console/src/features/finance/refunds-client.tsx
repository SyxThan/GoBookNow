"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePortalSession } from "@gobook/auth/use-session";
import {
  getAdminRefunds,
  type RefundSource,
  type RefundStatus,
} from "@gobook/api-client/bank-reconciliation";
import { formatMoney } from "@gobook/api-client/format";
import { EmptyState, PageHeading } from "@gobook/ui/primitives";
import {
  financeDate,
  FinancePagination,
  FinanceQueryState,
  refundHref,
  refundSourceLabels,
  refundStatusLabel,
} from "./finance-ui";

export function RefundsClient() {
  const session = usePortalSession();
  const [source, setSource] = useState<RefundSource>("PAYMENT");
  const [status, setStatus] = useState<RefundStatus | "">("");
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["admin-refunds", "list", session.token, source, status, page],
    enabled: session.ready && Boolean(session.token),
    queryFn: ({ signal }) =>
      getAdminRefunds(
        { source, status: status || undefined, page },
        session,
        signal,
      ),
    retry: false,
  });

  return (
    <main className="page-wrap">
      <PageHeading eyebrow="Tài chính" title="Hoàn tiền">
        Duyệt yêu cầu và ghi nhận các khoản đã chuyển trả cho khách.
      </PageHeading>
      <div className="panel mb-6 grid gap-4 p-5 sm:grid-cols-2">
        <label className="text-sm font-semibold">
          Nguồn hoàn tiền
          <select
            className="input mt-2"
            value={source}
            onChange={(event) => {
              setSource(event.target.value as RefundSource);
              setPage(1);
            }}
          >
            <option value="PAYMENT">{refundSourceLabels.PAYMENT}</option>
            <option value="BANK_TRANSACTION">
              {refundSourceLabels.BANK_TRANSACTION}
            </option>
          </select>
        </label>
        <label className="text-sm font-semibold">
          Trạng thái hoàn tiền
          <select
            className="input mt-2"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as RefundStatus | "");
              setPage(1);
            }}
          >
            <option value="">Tất cả trạng thái</option>
            <option value="PENDING">Đang xử lý</option>
            <option value="SUCCEEDED">Đã hoàn tiền</option>
            <option value="CANCELLED">Đã hủy</option>
          </select>
        </label>
      </div>
      <FinanceQueryState query={query}>
        {query.data &&
          (query.data.items.length ? (
            <ul className="space-y-3" aria-label="Danh sách hoàn tiền">
              {query.data.items.map((refund) => (
                <li
                  key={refund.id}
                  className="panel flex flex-wrap items-center justify-between gap-4 p-5"
                >
                  <div className="min-w-0">
                    <Link
                      className="font-semibold break-all text-info underline"
                      href={refundHref(refund.id, refund.source)}
                    >
                      {refund.id}
                    </Link>
                    <p className="mt-1 text-sm text-muted">
                      {refundStatusLabel(refund)} ·{" "}
                      {financeDate(refund.requestedAt)}
                    </p>
                  </div>
                  <p className="font-bold">
                    {formatMoney(refund.amount, refund.currency)}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="Chưa có yêu cầu hoàn tiền phù hợp">
              Hãy thử thay đổi nguồn hoặc trạng thái.
            </EmptyState>
          ))}
        {query.data && (
          <FinancePagination
            page={page}
            totalPages={query.data.totalPages}
            onPage={setPage}
          />
        )}
      </FinanceQueryState>
    </main>
  );
}
