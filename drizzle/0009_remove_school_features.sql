-- Moves people and courses over first, so nothing they still need is lost below.
-- Courses go to an admin: a real account before a demo one, then the oldest.
DO $$
DECLARE new_owner text;
BEGIN
	SELECT "id" INTO new_owner FROM "user" WHERE "role" = 'admin'
	ORDER BY ("email" LIKE '%@learnwise.test'), "created_at", "id" LIMIT 1;
	IF new_owner IS NULL AND EXISTS (SELECT 1 FROM "classes") THEN
		RAISE EXCEPTION 'Make someone an admin first (npm run user:role), so the courses can be given to them.';
	END IF;
	UPDATE "classes" SET "teacher_id" = new_owner
	WHERE "teacher_id" NOT IN (SELECT "id" FROM "user" WHERE "role" = 'admin');
END $$;--> statement-breakpoint
UPDATE "user" SET "role" = 'student' WHERE "role" = 'teacher';--> statement-breakpoint
DELETE FROM "quizzes" WHERE "module_id" IS NULL;--> statement-breakpoint
DELETE FROM "questions" WHERE "quiz_id" IS NULL OR "type" = 'short_answer';--> statement-breakpoint
DELETE FROM "notifications" WHERE "kind" NOT IN ('announcement', 'lesson', 'quiz', 'discussion', 'reply')
	OR ("kind" = 'quiz' AND "ref_id" NOT IN (SELECT "id" FROM "quizzes"));--> statement-breakpoint
DELETE FROM "notifications" n USING "user" u WHERE u."id" = n."user_id" AND u."role" <> 'admin'
	AND NOT EXISTS (SELECT 1 FROM "enrollments" e WHERE e."class_id" = n."class_id" AND e."student_id" = n."user_id");--> statement-breakpoint
ALTER TABLE "assignment_files" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assignments" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "submission_files" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "submissions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "assignment_files" CASCADE;--> statement-breakpoint
DROP TABLE "assignments" CASCADE;--> statement-breakpoint
DROP TABLE "submission_files" CASCADE;--> statement-breakpoint
DROP TABLE "submissions" CASCADE;--> statement-breakpoint
ALTER TABLE "classes" DROP CONSTRAINT "classes_invite_code_unique";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_quiz_or_bank";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."notification_kind";--> statement-breakpoint
CREATE TYPE "public"."notification_kind" AS ENUM('announcement', 'lesson', 'quiz', 'discussion', 'reply');--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "kind" SET DATA TYPE "public"."notification_kind" USING "kind"::"public"."notification_kind";--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "type" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."question_type";--> statement-breakpoint
CREATE TYPE "public"."question_type" AS ENUM('multiple_choice', 'true_false');--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "type" SET DATA TYPE "public"."question_type" USING "type"::"public"."question_type";--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'student'::text;--> statement-breakpoint
DROP TYPE "public"."role";--> statement-breakpoint
CREATE TYPE "public"."role" AS ENUM('student', 'admin');--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'student'::"public"."role";--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DATA TYPE "public"."role" USING "role"::"public"."role";--> statement-breakpoint
DROP INDEX "questions_owner_id_idx";--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "quiz_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "correct_option" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "quizzes" ALTER COLUMN "module_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "attempt_answers" DROP COLUMN "text";--> statement-breakpoint
ALTER TABLE "attempt_answers" DROP COLUMN "points";--> statement-breakpoint
ALTER TABLE "classes" DROP COLUMN "invite_code";--> statement-breakpoint
ALTER TABLE "classes" DROP COLUMN "capacity";--> statement-breakpoint
ALTER TABLE "classes" DROP COLUMN "schedules";--> statement-breakpoint
ALTER TABLE "notifications" DROP COLUMN "due_at";--> statement-breakpoint
ALTER TABLE "questions" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "questions" DROP COLUMN "sample_answer";--> statement-breakpoint
ALTER TABLE "quizzes" DROP COLUMN "max_attempts";--> statement-breakpoint
ALTER TABLE "quizzes" DROP COLUMN "closes_at";