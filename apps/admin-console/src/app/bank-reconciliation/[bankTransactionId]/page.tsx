import type { Metadata } from "next";
import { BankTransactionDetailClient } from "@/features/finance/bank-transaction-detail-client";

export const metadata: Metadata = { title: "Chi tiết giao dịch ngân hàng" };

export default async function Page({
  params,
}: {
  params: Promise<{ bankTransactionId: string }>;
}) {
  const { bankTransactionId } = await params;
  return <BankTransactionDetailClient id={bankTransactionId} />;
}
