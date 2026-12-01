"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePortalSession } from "@gobook/auth/use-session";
import { ActionFeedback } from "@gobook/auth/resource";
import {
  createBankRefund,
  getBankTransaction,
  matchBankTransaction,
  resolveBankTransaction,
} from "@gobook/api-client/bank-reconciliation";
import { formatMoney } from "@gobook/api-client/format";
import { Button, PageHeading } from "@gobook/ui/primitives";
import {
  bankStatusLabels,
  financeDate,
  financeErrorMessage,
  FinanceInfo,
  FinanceQueryState,
  refundHref,
  refundStatusLabel,
} from "./finance-ui";

type BankAction =
  | { kind: "match"; attemptId: string; reason: string }
  | { kind: "resolve"; reason: string }
  | {
      kind: "refund";
      amount: string;
      reasonNote?: string;
      intent: string;
      idempotencyKey: string;
    };
const notices: Record<BankAction["kind"], string> = {
  match: "Đã khớp giao dịch.",
  resolve: "Đã đánh dấu xử lý và lưu lý do.",
  refund: "Đã tạo yêu cầu hoàn tiền để duyệt.",
};
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function BankTransactionDetailClient({ id }: { id: string }) {
  const session = usePortalSession();
  const queryClient = useQueryClient();
  const submitting = useRef(false);
  const refundForm = useRef<HTMLFormElement>(null);
  const refundIntents = useRef(new Map<string, string>());
  const [formError, setFormError] = useState("");
  const query = useQuery({
    queryKey: ["admin-bank-transactions", "detail", session.token, id],
    enabled: session.ready && Boolean(session.token),
    queryFn: ({ signal }) => getBankTransaction(id, session, signal),
    retry: false,
  });
  const action = useMutation({
    mutationFn: async (input: BankAction) => {
      if (input.kind === "match") {
        await matchBankTransaction(
          id,
          { attemptId: input.attemptId, reason: input.reason },
          session,
        );
      } else if (input.kind === "resolve") {
        await resolveBankTransaction(id, input.reason, session);
      } else {
        await createBankRefund(
          id,
          {
            amount: input.amount,
            ...(input.reasonNote ? { reasonNote: input.reasonNote } : {}),
          },
          input.idempotencyKey,
          session,
        );
      }
    },
    onSuccess: async (_, input) => {
      if (input.kind === "refund") {
        refundIntents.current.delete(input.intent);
        refundForm.current?.reset();
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["admin-bank-transactions"],
        }),
        queryClient.invalidateQueries({ queryKey: ["admin-refunds"] }),
      ]);
    },
  });
  const detail = query.data;

  function submit(input: BankAction) {
    submitting.current = true;
    action.mutate(input, {
      onSettled: () => {
        submitting.current = false;
      },
    });
  }

  function handleAction(
    kind: BankAction["kind"],
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();
    if (!detail || submitting.current) return;
    action.reset();
    setFormError("");
    const data = new FormData(event.currentTarget);
    if (kind === "refund") {
      const amount = String(data.get("amount") ?? "").trim();
      const reasonNote =
        String(data.get("reasonNote") ?? "").trim() || undefined;
      if (
        !/^[1-9][0-9]{0,18}$/.test(amount) ||
        BigInt(amount) > BigInt(detail.amount)
      ) {
        setFormError(
          "Nhập số tiền nguyên dương trong giới hạn số tiền đã nhận.",
        );
        return;
      }
      const intent = JSON.stringify([amount, reasonNote]);
      const idempotencyKey =
        refundIntents.current.get(intent) ?? crypto.randomUUID();
      refundIntents.current.set(intent, idempotencyKey);
      submit({ kind, amount, reasonNote, intent, idempotencyKey });
      return;
    }

    const reason = String(data.get("reason") ?? "").trim();
    const attemptId = String(data.get("attemptId") ?? "").trim();
    if (!reason || (kind === "match" && !uuid.test(attemptId))) {
      setFormError(
        kind === "match"
          ? "Nhập mã Attempt hợp lệ và lý do khớp giao dịch."
          : "Nhập lý do xử lý giao dịch.",
      );
      return;
    }
    submit(kind === "match" ? { kind, attemptId, reason } : { kind, reason });
  }

  const canMatch = detail?.canMatch && detail.conflictCount === 0;
  const canRefund =
    detail &&
    detail.direction === "IN" &&
    !detail.appliedPaymentId &&
    detail.conflictCount === 0 &&
    [
      "UNMATCHED",
      "AMOUNT_MISMATCH",
      "WRONG_ACCOUNT",
      "LATE_PAYMENT",
      "MANUAL_REVIEW",
    ].includes(detail.status);
  return (
    <main className="page-wrap">
      <Link href="/bank-reconciliation" className="text-sm text-info underline">
        ← Danh sách đối soát
      </Link>
      <PageHeading eyebrow="Tài chính" title="Chi tiết giao dịch ngân hàng">
        {detail && (
          <span className="break-all">
            Mã giao dịch {detail.providerTransactionId}
          </span>
        )}
      </PageHeading>
      <FinanceQueryState query={query}>
        {detail && (
          <div className="space-y-6">
            <section
              className="panel p-5 sm:p-6"
              aria-label="Thông tin giao dịch"
            >
              <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <FinanceInfo label="Trạng thái">
                  {bankStatusLabels[detail.status]}
                </FinanceInfo>
                <FinanceInfo label="Số tiền">
                  {formatMoney(detail.amount, detail.currency)} ·{" "}
                  {detail.direction === "IN" ? "Tiền vào" : "Tiền ra"}
                </FinanceInfo>
                <FinanceInfo label="Tài khoản nhận">
                  {detail.bankCode} · {detail.accountNumberMasked}
                  {detail.subAccountMasked && ` · ${detail.subAccountMasked}`}
                </FinanceInfo>
                <FinanceInfo label="Tham chiếu ngân hàng">
                  {detail.bankReference}
                </FinanceInfo>
                <FinanceInfo label="Mã thanh toán">
                  {detail.paymentCode}
                </FinanceInfo>
                <FinanceInfo label="Mã từ nội dung chuyển khoản">
                  {detail.transferReferences.join(", ")}
                </FinanceInfo>
                <FinanceInfo label="Đã chuyển lúc">
                  {financeDate(detail.transactedAt)}
                </FinanceInfo>
                <FinanceInfo label="GoBookNow nhận lúc">
                  {financeDate(detail.receivedAt)}
                </FinanceInfo>
                <FinanceInfo label="Đã xử lý lúc">
                  {financeDate(detail.processedAt)}
                </FinanceInfo>
                <FinanceInfo label="Kết quả đối soát">
                  {detail.matchingReason}
                </FinanceInfo>
                <FinanceInfo label="Attempt liên quan">
                  {detail.matchedAttemptId}
                </FinanceInfo>
                <FinanceInfo label="Đã đánh dấu xử lý">
                  {financeDate(detail.resolvedAt)}
                </FinanceInfo>
                <FinanceInfo label="Payment đã ghi nhận">
                  {detail.appliedPaymentId && (
                    <Link
                      href={`/transactions/${encodeURIComponent(detail.appliedPaymentId)}`}
                      className="text-info underline"
                    >
                      Mở chi tiết Payment
                    </Link>
                  )}
                </FinanceInfo>
              </dl>
            </section>
            <ActionFeedback
              error={
                formError ||
                (action.isError ? financeErrorMessage(action.error) : undefined)
              }
              notice={
                action.isSuccess ? notices[action.variables.kind] : undefined
              }
            />
            {(canMatch || detail.canResolve || canRefund) && (
              <div className="grid gap-5 xl:grid-cols-2">
                {canMatch && (
                  <form
                    className="panel space-y-3 p-5"
                    onSubmit={(event) => handleAction("match", event)}
                  >
                    <h2 className="text-xl">Khớp thủ công</h2>
                    <label className="block text-sm font-semibold">
                      Mã Attempt
                      <input
                        name="attemptId"
                        className="input mt-2"
                        required
                        maxLength={36}
                        defaultValue={detail.matchedAttemptId ?? ""}
                        disabled={action.isPending}
                      />
                    </label>
                    <label className="block text-sm font-semibold">
                      Lý do khớp
                      <textarea
                        name="reason"
                        className="input mt-2"
                        rows={3}
                        required
                        maxLength={500}
                        disabled={action.isPending}
                      />
                    </label>
                    <Button
                      type="submit"
                      loading={
                        action.isPending && action.variables?.kind === "match"
                      }
                      disabled={action.isPending}
                    >
                      Khớp giao dịch
                    </Button>
                  </form>
                )}
                {detail.canResolve && (
                  <form
                    className="panel space-y-3 p-5"
                    onSubmit={(event) => handleAction("resolve", event)}
                  >
                    <h2 className="text-xl">Đánh dấu đã xử lý</h2>
                    <p className="text-sm text-muted">
                      Lưu kết quả đối soát vào nhật ký giao dịch.
                    </p>
                    <label className="block text-sm font-semibold">
                      Lý do xử lý
                      <textarea
                        name="reason"
                        className="input mt-2"
                        rows={3}
                        required
                        maxLength={500}
                        disabled={action.isPending}
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="secondary"
                      loading={
                        action.isPending && action.variables?.kind === "resolve"
                      }
                      disabled={action.isPending}
                    >
                      Lưu kết quả xử lý
                    </Button>
                  </form>
                )}
                {canRefund && (
                  <form
                    ref={refundForm}
                    className="panel space-y-3 p-5"
                    onSubmit={(event) => handleAction("refund", event)}
                  >
                    <h2 className="text-xl">Yêu cầu hoàn khoản thu</h2>
                    <label className="block text-sm font-semibold">
                      Số tiền hoàn (VND)
                      <input
                        name="amount"
                        className="input mt-2"
                        inputMode="numeric"
                        pattern="[1-9][0-9]*"
                        required
                        maxLength={19}
                        disabled={action.isPending}
                      />
                    </label>
                    <label className="block text-sm font-semibold">
                      Lý do hoàn (tùy chọn)
                      <textarea
                        name="reasonNote"
                        className="input mt-2"
                        rows={3}
                        maxLength={500}
                        disabled={action.isPending}
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="secondary"
                      loading={
                        action.isPending && action.variables?.kind === "refund"
                      }
                      disabled={action.isPending}
                    >
                      Tạo yêu cầu hoàn
                    </Button>
                  </form>
                )}
              </div>
            )}
            <section className="panel space-y-3 p-5 sm:p-6">
              <h2 className="text-xl">Hoàn tiền từ giao dịch này</h2>
              {detail.refunds.length ? (
                <ul className="divide-y divide-line/20">
                  {detail.refunds.map((refund) => (
                    <li
                      key={refund.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <span>
                        {formatMoney(refund.amount, refund.currency)} ·{" "}
                        {refundStatusLabel(refund)}
                      </span>
                      <Link
                        className="text-info underline"
                        href={refundHref(refund.id, "BANK_TRANSACTION")}
                      >
                        Xem yêu cầu hoàn
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted">Chưa có yêu cầu hoàn tiền.</p>
              )}
            </section>
            <section className="panel space-y-3 p-5 sm:p-6">
              <h2 className="text-xl">Giao dịch gửi lại có xung đột</h2>
              {detail.conflicts.length ? (
                <ul className="divide-y divide-line/20">
                  {detail.conflicts.map((conflict, index) => (
                    <li
                      key={`${conflict.receivedAt}-${index}`}
                      className="py-3 text-sm"
                    >
                      {financeDate(conflict.receivedAt)} ·{" "}
                      {conflict.direction === "IN" ? "Tiền vào" : "Tiền ra"} ·{" "}
                      {formatMoney(conflict.amount, conflict.currency)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted">Chưa ghi nhận xung đột.</p>
              )}
            </section>
            <section className="panel space-y-3 p-5 sm:p-6">
              <h2 className="text-xl">Nhật ký đối soát</h2>
              {detail.audit.length ? (
                <ol className="divide-y divide-line/20">
                  {detail.audit.map((audit) => (
                    <li key={audit.id} className="space-y-1 py-3">
                      <p className="font-semibold">{audit.action}</p>
                      <p className="break-all text-sm text-muted">
                        {financeDate(audit.createdAt)}
                        {audit.actorUserId && ` · ${audit.actorUserId}`}
                      </p>
                      {audit.reason && (
                        <p className="break-words text-sm">{audit.reason}</p>
                      )}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted">
                  Chưa có thao tác đối soát thủ công.
                </p>
              )}
            </section>
          </div>
        )}
      </FinanceQueryState>
    </main>
  );
}
