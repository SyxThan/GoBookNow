import type { Metadata } from "next";
import { BankTransactionsClient } from "@/features/finance/bank-transactions-client";

export const metadata: Metadata = { title: "Đối soát Bank QR" };

export default function Page() {
  return <BankTransactionsClient />;
}
