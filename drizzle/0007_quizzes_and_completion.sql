CREATE TABLE "course_completions" (
	"class_id" integer NOT NULL,
	"student_id" text NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "course_completions_student_id_class_id_pk" PRIMARY KEY("student_id","class_id")
);
--> statement-breakpoint
ALTER TABLE "quizzes" ADD COLUMN "module_id" integer;--> statement-breakpoint
ALTER TABLE "quizzes" ADD COLUMN "pass_mark" integer DEFAULT 70 NOT NULL;--> statement-breakpoint
ALTER TABLE "quizzes" ADD COLUMN "retry_wait_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "course_completions" ADD CONSTRAINT "course_completions_class_id_classes_id_fk" FOREIGN KEY ("class_id") REFERENCES "public"."classes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "course_completions" ADD CONSTRAINT "course_completions_student_id_user_id_fk" FOREIGN KEY ("student_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_completions_class_id_idx" ON "course_completions" USING btree ("class_id");--> statement-breakpoint
ALTER TABLE "quizzes" ADD CONSTRAINT "quizzes_module_id_modules_id_fk" FOREIGN KEY ("module_id") REFERENCES "public"."modules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quizzes_module_id_idx" ON "quizzes" USING btree ("module_id");