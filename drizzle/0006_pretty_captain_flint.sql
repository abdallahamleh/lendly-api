ALTER TABLE "users" ADD COLUMN "password_changed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "bookings_customer_id_idx" ON "bookings" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "bookings_lender_id_idx" ON "bookings" USING btree ("lender_id");--> statement-breakpoint
CREATE INDEX "bookings_item_id_idx" ON "bookings" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "item_photos_item_id_idx" ON "item_photos" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "items_lender_id_idx" ON "items" USING btree ("lender_id");