"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionFeedback } from "@gobook/auth/resource";
import { usePortalSession } from "@gobook/auth/use-session";
import {
  approveAdminRefund,
  completeAdminRefund,
  getAdminRefund,
  type RefundSource,
} from "@gobook/api-client/bank-reconciliation";
import { formatMoney } from "@gobook/api-client/format";
import { Button, PageHeading } from "@gobook/ui/primitives";
import {
  financeDate,
  financeErrorMessage,
  FinanceInfo,
  FinanceQueryState,
  refundSourceLabels,
  refundStatusLabel,
} from "./finance-ui";

type RefundAction =
  | { kind: "approve" }
  | { kind: "complete"; transferReference: string; evidenceNote?: string };

export function RefundDetailClient({
  id,
  source,
}: {
  id: string;
  source: RefundSource;
}) {
  const session = usePortalSession();
  const queryClient = useQueryClient();
  const submitting = useRef(false);
  const [formError, setFormError] = useState("");
  const queryKey = ["admin-refunds", "detail", session.token, source, id];
  const query = useQuery({
    queryKey,
    enabled: session.ready && Boolean(session.token),
    queryFn: ({ signal }) => getAdminRefund(id, source, session, signal),
    retry: false,
  });
  const action = useMutation({
    mutationFn: (input: RefundAction) =>
      input.kind === "approve"
        ? approveAdminRefund(id, source, session)
        : completeAdminRefund(
            id,
            source,
            {
              transferReference: input.transferReference,
              ...(input.evidenceNote
                ? { evidenceNote: input.evidenceNote }
                : {}),
            },
            session,
          ),
    onSuccess: async (refund) => {
      queryClient.setQueryData(queryKey, refund);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["admin-refunds"] }),
        queryClient.invalidateQueries({
          queryKey: ["admin-bank-transactions"],
        }),
      ]);
    },
  });
  const refund = query.data;

  function submit(input: RefundAction) {
    if (submitting.current) return;
    submitting.current = true;
    setFormError("");
    action.mutate(input, {
      onSettled: () => {
        submitting.current = false;
      },
    });
  }

  function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const data = new FormData(event.currentTarget);
    const transferReference = String(
      data.get("transferReference") ?? "",
    ).trim();
    const evidenceNote =
      String(data.get("evidenceNote") ?? "").trim() || undefined;
    if (!transferReference) {
      action.reset();
      setFormError("Nhập mã giao dịch của khoản tiền đã chuyển trả.");
      return;
    }
    submit({ kind: "complete", transferReference, evidenceNote });
  }

  return (
    <main className="page-wrap">
      <Link href="/refunds" className="text-sm text-info underline">
        ← Danh sách hoàn tiền
      </Link>
      <PageHeading eyebrow="Tài chính" title="Chi tiết hoàn tiền">
        <span className="break-all">{id}</span>
      </PageHeading>
      <FinanceQueryState query={query}>
        {refund && (
          <div className="space-y-6">
            <section
              className="panel p-5 sm:p-6"
              aria-label="Thông tin hoàn tiền"
            >
              <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <FinanceInfo label="Nguồn hoàn tiền">
                  {refundSourceLabels[refund.source]}
                </FinanceInfo>
                <FinanceInfo label="Trạng thái">
                  {refundStatusLabel(refund)}
                </FinanceInfo>
                <FinanceInfo label="Số tiền">
                  {formatMoney(refund.amount, refund.currency)} ·{" "}
                  {refund.kind === "FULL" ? "Toàn phần" : "Một phần"}
                </FinanceInfo>
                <FinanceInfo label="Giao dịch nguồn">
                  {refund.paymentId && (
                    <Link
                      href={`/transactions/${encodeURIComponent(refund.paymentId)}`}
                      className="text-info underline"
                    >
                      Mở chi tiết Payment
                    </Link>
                  )}
                  {refund.bankTransactionId && (
                    <Link
                      href={`/bank-reconciliation/${encodeURIComponent(refund.bankTransactionId)}`}
                      className="text-info underline"
                    >
                      Mở giao dịch ngân hàng
                    </Link>
                  )}
                </FinanceInfo>
                <FinanceInfo label="Lý do">
                  {refund.reasonNote ?? refund.reason}
                </FinanceInfo>
                <FinanceInfo label="Yêu cầu lúc">
                  {financeDate(refund.requestedAt)}
                </FinanceInfo>
                <FinanceInfo label="Duyệt lúc">
                  {financeDate(refund.approvedAt)}
                </FinanceInfo>
                <FinanceInfo label="Người duyệt">
                  {refund.approvedByUserId}
                </FinanceInfo>
                <FinanceInfo label="Ghi nhận hoàn thành lúc">
                  {financeDate(refund.succeededAt)}
                </FinanceInfo>
                <FinanceInfo label="Người ghi nhận">
                  {refund.executedByUserId}
                </FinanceInfo>
                <FinanceInfo label="Mã giao dịch hoàn tiền">
                  {refund.transferReference}
                </FinanceInfo>
                <FinanceInfo label="Ghi chú chứng từ">
                  {refund.evidenceNote}
                </FinanceInfo>
                {refund.cancelledAt && (
                  <FinanceInfo label="Hủy lúc">
                    {financeDate(refund.cancelledAt)}
                  </FinanceInfo>
                )}
              </dl>
            </section>
            <ActionFeedback
              error={
                formError ||
                (action.isError ? financeErrorMessage(action.error) : undefined)
              }
              notice={
                action.isSuccess
                  ? action.variables.kind === "approve"
                    ? "Đã duyệt yêu cầu. Có thể ghi nhận sau khi chuyển trả."
                    : "Đã ghi nhận hoàn tiền và chứng từ."
                  : undefined
              }
            />
            {refund.status === "PENDING" &&
              (refund.approvedAt ? (
                <form
                  className="panel max-w-2xl space-y-4 p-5 sm:p-6"
                  onSubmit={complete}
                >
                  <h2 className="text-xl">Ghi nhận đã chuyển trả</h2>
                  <p className="text-sm text-muted">
                    Nhập mã giao dịch sau khi đã chuyển khoản cho khách và đối
                    chiếu chứng từ.
                  </p>
                  <label className="block text-sm font-semibold">
                    Mã chuyển khoản ngân hàng
                    <input
                      name="transferReference"
                      className="input mt-2"
                      required
                      maxLength={128}
                      disabled={action.isPending}
                    />
                  </label>
                  <label className="block text-sm font-semibold">
                    Ghi chú chứng từ (tùy chọn)
                    <textarea
                      name="evidenceNote"
                      className="input mt-2"
                      rows={3}
                      maxLength={500}
                      disabled={action.isPending}
                    />
                  </label>
                  <Button type="submit" loading={action.isPending}>
                    Ghi nhận hoàn tiền
                  </Button>
                </form>
              ) : (
                <section className="panel max-w-2xl space-y-4 p-5 sm:p-6">
                  <h2 className="text-xl">Duyệt yêu cầu hoàn tiền</h2>
                  <p className="text-sm text-muted">
                    Kiểm tra khoản thu và số tiền hoàn trước khi duyệt bước
                    chuyển khoản.
                  </p>
                  <Button
                    type="button"
                    loading={action.isPending}
                    onClick={() => submit({ kind: "approve" })}
                  >
                    Duyệt hoàn tiền
                  </Button>
                </section>
              ))}
          </div>
        )}
      </FinanceQueryState>
    </main>
  );
}
