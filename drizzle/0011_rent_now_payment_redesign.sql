-- Dev/test data only (spec D20): the old date-based bookings can't be mapped
-- onto the new dateless, rental_days-based state machine, so we drop them
-- rather than migrate them. Users, items and photos are untouched.
DELETE FROM bookings;--> statement-breakpoint
DELETE FROM stripe_events;--> statement-breakpoint
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_no_overlap;--> statement-breakpoint
CREATE TYPE "public"."booking_close_reason" AS ENUM('declined', 'decision_expired', 'other_request_accepted', 'item_withdrawn', 'payment_expired', 'handover_expired', 'packet_failed', 'packet_cancelled_externally', 'cancelled_by_customer', 'cancelled_by_lender');--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "status" SET DEFAULT 'pending'::text;--> statement-breakpoint
DROP TYPE "public"."booking_status";--> statement-breakpoint
CREATE TYPE "public"."booking_status" AS ENUM('pending', 'awaiting_payment', 'paid', 'handed_over', 'active', 'returning', 'completed', 'rejected', 'cancelled');--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "status" SET DEFAULT 'pending'::"public"."booking_status";--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "status" SET DATA TYPE "public"."booking_status" USING "status"::"public"."booking_status";--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "rental_days" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "close_reason" "booking_close_reason";--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "needs_attention_reason" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "handed_over_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "picked_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "returned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "due_reminder_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "overdue_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "needs_attention_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_return_status_5_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "flagged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "flag_reason" text;--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_one_out_per_item" ON "bookings" USING btree ("item_id") WHERE status in ('awaiting_payment','paid','handed_over','active','returning');--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_one_pending_per_customer_item" ON "bookings" USING btree ("item_id","customer_id") WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "start_date";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "end_date";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "lender_confirmed_dropoff_at";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "customer_confirmed_dropoff_at";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "lender_confirmed_return_at";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "customer_confirmed_return_at";--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_rental_days_check" CHECK ("rental_days" between 1 and 14);