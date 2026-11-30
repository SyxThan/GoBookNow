import type { Metadata } from "next";
import { RefundsClient } from "@/features/finance/refunds-client";

export const metadata: Metadata = { title: "Hoàn tiền" };

export default function Page() {
  return <RefundsClient />;
}
