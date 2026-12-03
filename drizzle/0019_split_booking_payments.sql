CREATE TABLE "booking_payments" (
	"booking_id" uuid PRIMARY KEY NOT NULL,
	"stripe_checkout_session_id" text,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"stripe_transfer_id" text,
	"captured_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "booking_payments" ADD CONSTRAINT "booking_payments_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Data copy (hand-written): one payment row for EVERY booking, so code can
-- always expect it.
INSERT INTO "booking_payments" ("booking_id", "stripe_checkout_session_id", "stripe_payment_intent_id", "stripe_charge_id", "stripe_transfer_id", "captured_at", "released_at", "error", "created_at", "updated_at")
SELECT "id", "stripe_checkout_session_id", "stripe_payment_intent_id", "stripe_charge_id", "stripe_transfer_id", "rental_fee_captured_at", "rental_fee_released_at", "payment_error", "created_at", "updated_at"
FROM "bookings";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "stripe_checkout_session_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "stripe_payment_intent_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "stripe_charge_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "stripe_transfer_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "rental_fee_captured_at";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "rental_fee_released_at";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "payment_error";