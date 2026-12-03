ALTER TABLE "bookings" ADD COLUMN "packeta_customer_pickup_point_name" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_dropoff_barcode" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "packeta_return_barcode" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "packeta_default_pickup_point_name" text;