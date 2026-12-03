CREATE TYPE "public"."packet_leg" AS ENUM('dropoff', 'return');--> statement-breakpoint
CREATE TABLE "booking_packets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"leg" "packet_leg" NOT NULL,
	"point_id" text,
	"point_name" text,
	"packet_id" text,
	"status" integer,
	"barcode" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "booking_packets" ADD CONSTRAINT "booking_packets_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "booking_packets_booking_leg" ON "booking_packets" USING btree ("booking_id","leg");--> statement-breakpoint
-- Data copy (hand-written). A leg row only where that leg has data. The one old
-- packet_error goes to the return leg when the booking has return data or is
-- already past drop-off (active/returning/completed: only return steps run
-- there, e.g. a failed step-6 creation), otherwise to the drop-off leg.
INSERT INTO "booking_packets" ("booking_id", "leg", "point_id", "point_name", "packet_id", "status", "barcode", "error", "created_at", "updated_at")
SELECT "id", 'return', "packeta_return_point_id", "packeta_return_point_name", "packeta_return_packet_id", "packeta_return_status", "packeta_return_barcode", "packet_error", "created_at", "updated_at"
FROM "bookings"
WHERE "packeta_return_point_id" IS NOT NULL
   OR "packeta_return_point_name" IS NOT NULL
   OR "packeta_return_packet_id" IS NOT NULL
   OR "packeta_return_status" IS NOT NULL
   OR "packeta_return_barcode" IS NOT NULL
   OR ("packet_error" IS NOT NULL AND "status" IN ('active','returning','completed'));--> statement-breakpoint
INSERT INTO "booking_packets" ("booking_id", "leg", "point_id", "point_name", "packet_id", "status", "barcode", "error", "created_at", "updated_at")
SELECT b."id", 'dropoff', b."packeta_customer_pickup_point_id", b."packeta_customer_pickup_point_name", b."packeta_dropoff_packet_id", b."packeta_dropoff_status", b."packeta_dropoff_barcode",
       CASE WHEN r."id" IS NULL THEN b."packet_error" END, b."created_at", b."updated_at"
FROM "bookings" b
LEFT JOIN "booking_packets" r ON r."booking_id" = b."id" AND r."leg" = 'return'
WHERE b."packeta_customer_pickup_point_id" IS NOT NULL
   OR b."packeta_customer_pickup_point_name" IS NOT NULL
   OR b."packeta_dropoff_packet_id" IS NOT NULL
   OR b."packeta_dropoff_status" IS NOT NULL
   OR b."packeta_dropoff_barcode" IS NOT NULL
   OR (b."packet_error" IS NOT NULL AND r."id" IS NULL);--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_customer_pickup_point_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_customer_pickup_point_name";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_dropoff_packet_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_dropoff_status";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_dropoff_barcode";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_return_packet_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_return_status";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_return_barcode";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_return_point_id";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packeta_return_point_name";--> statement-breakpoint
ALTER TABLE "bookings" DROP COLUMN "packet_error";