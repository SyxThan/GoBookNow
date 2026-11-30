import { Prisma } from '../generated/prisma/client.js';

/** Call after locking the Booking, Payment and PaymentAttempt in that order. */
export async function lockBookingPaymentEntitlements(
  transaction: Pick<Prisma.TransactionClient, '$queryRaw'>,
  bookingId: string,
): Promise<string[]> {
  // New holds acquire Slots before Voucher. Settlement uses the same order.
  await transaction.$queryRaw(Prisma.sql`
    SELECT s."id" FROM "slots" s
    WHERE EXISTS (
      SELECT 1 FROM "booking_items" bi
      WHERE bi."booking_id" = ${bookingId}::uuid AND bi."slot_id" = s."id"
    )
    ORDER BY s."id" FOR UPDATE OF s
  `);
  await transaction.$queryRaw(Prisma.sql`
    SELECT v."id" FROM "vouchers" v
    INNER JOIN "bookings" b ON b."voucher_id" = v."id"
    WHERE b."id" = ${bookingId}::uuid FOR UPDATE OF v
  `);
  const reservations = await transaction.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT r."id" FROM "reservations" r
    INNER JOIN "booking_items" bi ON bi."id" = r."booking_item_id"
    WHERE bi."booking_id" = ${bookingId}::uuid
    ORDER BY r."id" FOR UPDATE OF r, bi
  `);
  await transaction.$queryRaw(Prisma.sql`
    SELECT "id" FROM "voucher_claims"
    WHERE "booking_id" = ${bookingId}::uuid FOR UPDATE
  `);
  return reservations.map(({ id }) => id);
}
