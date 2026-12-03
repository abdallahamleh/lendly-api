CREATE TYPE "public"."booking_role" AS ENUM('lender', 'customer');--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "handover_pending_by" "booking_role";--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "handover_pending_at" timestamp with time zone;