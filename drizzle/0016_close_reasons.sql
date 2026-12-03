UPDATE "bookings" SET "close_reason" = 'handover_expired' WHERE "close_reason" = 'packet_failed';--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "close_reason" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."booking_close_reason";--> statement-breakpoint
CREATE TYPE "public"."booking_close_reason" AS ENUM('declined', 'decision_expired', 'other_request_accepted', 'item_withdrawn', 'payment_expired', 'handover_expired', 'packet_cancelled_externally', 'cancelled_by_customer', 'cancelled_by_lender', 'cancelled_by_lendly');--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "close_reason" SET DATA TYPE "public"."booking_close_reason" USING "close_reason"::"public"."booking_close_reason";
