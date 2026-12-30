CREATE TYPE "public"."course_level" AS ENUM('beginner', 'intermediate', 'advanced');--> statement-breakpoint
ALTER TABLE "classes" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "classes" ADD COLUMN "level" "course_level" DEFAULT 'beginner' NOT NULL;--> statement-breakpoint
ALTER TABLE "classes" ADD COLUMN "estimated_hours" integer;