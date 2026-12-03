CREATE TYPE "public"."auth_provider" AS ENUM('local', 'google');--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auth_provider" "auth_provider" DEFAULT 'local' NOT NULL;