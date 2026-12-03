CREATE TABLE "mock_packets" (
	"packet_id" text PRIMARY KEY NOT NULL,
	"booking_id" uuid NOT NULL,
	"leg" "packet_leg" NOT NULL,
	"point_id" text,
	"status" integer DEFAULT 1 NOT NULL,
	"status_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mock_packets" ADD CONSTRAINT "mock_packets_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;