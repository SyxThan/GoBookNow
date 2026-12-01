"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  getBankQrPayment,
  getPaymentResult,
  initiateBankQrPayment,
  initiateSePayPayment,
  type BankQrPaymentResponse,
  type CustomerBooking,
} from "@/lib/api-client";

type TokenUpdate = (token: string | null) => void;

export type BankQrReceipt = {
  payment: BankQrPaymentResponse;
  receivedAt: number;
};

function receive(payment: BankQrPaymentResponse): BankQrReceipt {
  return { payment, receivedAt: performance.now() };
}

function hasConflict(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

export async function startBookingPayment(
  bookingId: string,
  token: string | null,
  onToken: TokenUpdate,
) {
  const bank = async () => ({
    method: "BANK_QR" as const,
    receipt: receive(await initiateBankQrPayment(bookingId, token, onToken)),
  });

  try {
    return await bank();
  } catch (error) {
    if (!hasConflict(error, "BANK_QR_DISABLED", "HOSTED_CHECKOUT_ACTIVE")) {
      throw error;
    }
  }

  try {
    return {
      method: "HOSTED_CHECKOUT" as const,
      payment: await initiateSePayPayment(bookingId, token, onToken),
    };
  } catch (error) {
    if (hasConflict(error, "BANK_QR_ACTIVE")) {
      return {
        method: "BANK_QR" as const,
        receipt: receive(await getBankQrPayment(bookingId, token, onToken)),
      };
    }
    if (hasConflict(error, "BANK_QR_REQUIRED")) return bank();
    throw error;
  }
}

export function useBankQrCheckout(
  bookingId: string | undefined,
  token: string | null,
  onToken: TokenUpdate,
  restoreExisting: boolean,
) {
  const client = useQueryClient();
  const queryKey = ["bank-qr-checkout", bookingId, token];
  const enabled = Boolean(bookingId && token && restoreExisting);
  const query = useQuery({
    queryKey,
    enabled,
    queryFn: async ({ signal }) => {
      if (!bookingId) return null;
      try {
        return receive(
          await getBankQrPayment(bookingId, token, onToken, signal),
        );
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.status === 404 &&
          error.code === "BANK_QR_ATTEMPT_NOT_FOUND"
        ) {
          return null;
        }
        throw error;
      }
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });

  return {
    receipt: bookingId && token ? query.data : undefined,
    loading: enabled && query.isPending,
    error: query.error,
    refetch: query.refetch,
    remember: (receipt: BankQrReceipt) =>
      client.setQueryData(queryKey, receipt),
  };
}

export function estimatedBankServerTime(receipt: BankQrReceipt): number {
  return (
    Date.parse(receipt.payment.serverTime) +
    Math.max(0, performance.now() - receipt.receivedAt)
  );
}

export function useClosedBookingPayment(
  booking: CustomerBooking | undefined,
  token: string | null,
  onToken: TokenUpdate,
  hasBankReceipt: boolean,
) {
  const paymentId = booking?.paymentSummary?.paymentId;
  const closed =
    booking?.bookingStatus === "EXPIRED" ||
    booking?.bookingStatus === "CANCELLED";
  const query = useQuery({
    queryKey: ["closed-booking-payment", paymentId, token],
    enabled: Boolean(closed && !hasBankReceipt && paymentId && token),
    queryFn: ({ signal }) =>
      getPaymentResult(paymentId!, token, onToken, signal),
    retry: false,
    gcTime: 0,
  });

  return {
    href:
      closed && paymentId
        ? `/payment/result?paymentId=${encodeURIComponent(paymentId)}`
        : null,
    reviewRequired: Boolean(
      query.data?.id === paymentId &&
      query.data?.booking.id === booking?.id &&
      query.data?.bankQrReviewRequired,
    ),
  };
}
