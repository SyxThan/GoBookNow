import type { Metadata } from "next";
import { RefundDetailClient } from "@/features/finance/refund-detail-client";

export const metadata: Metadata = { title: "Chi tiết hoàn tiền" };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ refundId: string }>;
  searchParams: Promise<{ source?: string | string[] }>;
}) {
  const [{ refundId }, query] = await Promise.all([params, searchParams]);
  const source =
    query.source === "BANK_TRANSACTION" ? "BANK_TRANSACTION" : "PAYMENT";
  return <RefundDetailClient id={refundId} source={source} />;
}
