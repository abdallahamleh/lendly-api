ALTER TABLE "bookings" ADD COLUMN "packeta_customer_pickup_point_id" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_dropoff_packet_id" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_dropoff_status" integer;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_return_packet_id" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_return_status" integer;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packet_error" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "packeta_default_pickup_point_id" text;