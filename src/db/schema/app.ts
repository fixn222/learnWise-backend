import {
    boolean,
    check,
    date,
    integer,
    jsonb,
    numeric,
    pgEnum,
    pgTable,
    text,
    timestamp,
    unique,
    varchar,
    index,
    primaryKey
} from "drizzle-orm/pg-core";
import {relations, sql} from "drizzle-orm";
import {user} from "./auth.js";

export const courseLevelEnum = pgEnum('course_level', ['beginner', 'intermediate', 'advanced']);
export const classStatusEnum = pgEnum('class_status', ['active', 'inactive', 'archived']);

const timestamps = {
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().$onUpdate(() => new Date()).notNull()
}

export const departments = pgTable('departments', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    code: varchar('code', {length: 50}).notNull().unique(),
    name: varchar('name', {length: 255}).notNull(),
    description: varchar('description', {length: 255}),
    ...timestamps
});

export const subjects = pgTable('subjects', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    departmentId: integer('department_id').notNull().references(() => departments.id, { onDelete: 'restrict' }),
    name: varchar('name', {length: 255}).notNull(),
    code: varchar('code', {length: 50}).notNull().unique(),
    description: varchar('description', {length: 255}),
    ...timestamps
});

export const classes = pgTable('classes', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    subjectId: integer('subject_id').notNull().references(() => subjects.id, { onDelete: 'cascade' }),
    teacherId: text('teacher_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    inviteCode: text('invite_code').notNull().unique(),
    name: varchar('name', {length: 255}).notNull(),
    // Not used any more: a leftover from when banners were in Cloudinary.
    bannerCldPubId: text('banner_cld_pub_id'),
    bannerUrl: text('banner_url'),
    description: text('description'),
    capacity: integer('capacity').default(50).notNull(),
    status: classStatusEnum('status').default('active').notNull(),
    // In the public catalogue since then. Empty means hidden.
    publishedAt: timestamp('published_at', { withTimezone: true }),
    level: courseLevelEnum('level').default('beginner').notNull(),
    estimatedHours: integer('estimated_hours'),
    schedules: jsonb('schedules').$type<any[]>().default([]).notNull(),
    ...timestamps
}, (table) => [
    index('classes_subject_id_idx').on(table.subjectId),
    index('classes_teacher_id_idx').on(table.teacherId),
]);

export const enrollments = pgTable('enrollments', {
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
}, (table) => [
    primaryKey({ columns: [table.studentId, table.classId] }),
    unique('enrollments_student_id_class_id_unique').on(table.studentId, table.classId),
    index('enrollments_student_id_idx').on(table.studentId),
    index('enrollments_class_id_idx').on(table.classId),
]);

export const lessonStatusEnum = pgEnum('lesson_status', ['draft', 'published']);

export type LessonLink = { title: string; url: string };

export const modules = pgTable('modules', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    title: varchar('title', {length: 255}).notNull(),
    position: integer('position').notNull(),
    ...timestamps
}, (table) => [
    index('modules_class_id_idx').on(table.classId),
]);

export const lessons = pgTable('lessons', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    moduleId: integer('module_id').notNull().references(() => modules.id, { onDelete: 'cascade' }),
    title: varchar('title', {length: 255}).notNull(),
    // HTML, cleaned by lib/lesson-content.ts before it is saved.
    content: text('content').default('').notNull(),
    videoUrl: text('video_url'),
    links: jsonb('links').$type<LessonLink[]>().default([]).notNull(),
    status: lessonStatusEnum('status').default('draft').notNull(),
    position: integer('position').notNull(),
    ...timestamps
}, (table) => [
    index('lessons_module_id_idx').on(table.moduleId),
]);

export const lessonFiles = pgTable('lesson_files', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    lessonId: integer('lesson_id').notNull().references(() => lessons.id, { onDelete: 'cascade' }),
    name: varchar('name', {length: 255}).notNull(),
    size: integer('size').notNull(),
    // Where lib/storage.ts put it, e.g. "local:<uuid>".
    storageKey: text('storage_key').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
    index('lesson_files_lesson_id_idx').on(table.lessonId),
]);

/** One row per lesson a student has completed. */
export const lessonProgress = pgTable('lesson_progress', {
    lessonId: integer('lesson_id').notNull().references(() => lessons.id, { onDelete: 'cascade' }),
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    completedAt: timestamp('completed_at').defaultNow().notNull(),
}, (table) => [
    primaryKey({ columns: [table.studentId, table.lessonId] }),
    index('lesson_progress_lesson_id_idx').on(table.lessonId),
]);

// ---- Assignments ----

export const workStatusEnum = pgEnum('work_status', ['draft', 'published']);
export const questionTypeEnum = pgEnum('question_type', ['multiple_choice', 'true_false', 'short_answer']);

const time = (name: string) => timestamp(name, { withTimezone: true });
/** Marks can be fractions, such as 7.5. */
const marks = (name: string) => numeric(name, { precision: 7, scale: 2, mode: 'number' });

export const assignments = pgTable('assignments', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    title: varchar('title', {length: 255}).notNull(),
    // HTML, cleaned by lib/lesson-content.ts before it is saved.
    instructions: text('instructions').default('').notNull(),
    points: integer('points').default(100).notNull(),
    dueAt: time('due_at'),
    status: workStatusEnum('status').default('draft').notNull(),
    ...timestamps
}, (table) => [
    index('assignments_class_id_idx').on(table.classId),
]);

export const assignmentFiles = pgTable('assignment_files', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    assignmentId: integer('assignment_id').notNull().references(() => assignments.id, { onDelete: 'cascade' }),
    name: varchar('name', {length: 255}).notNull(),
    size: integer('size').notNull(),
    storageKey: text('storage_key').notNull().unique(),
}, (table) => [
    index('assignment_files_assignment_id_idx').on(table.assignmentId),
]);

/** One student's work on one assignment. It's a private draft until submittedAt is set. */
export const submissions = pgTable('submissions', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    assignmentId: integer('assignment_id').notNull().references(() => assignments.id, { onDelete: 'cascade' }),
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    // Plain text, unlike the instructions.
    content: text('content').default('').notNull(),
    submittedAt: time('submitted_at'),
    grade: marks('grade'),
    feedback: text('feedback').default('').notNull(),
    ...timestamps
}, (table) => [
    unique('submissions_assignment_id_student_id_unique').on(table.assignmentId, table.studentId),
    index('submissions_student_id_idx').on(table.studentId),
]);

export const submissionFiles = pgTable('submission_files', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    submissionId: integer('submission_id').notNull().references(() => submissions.id, { onDelete: 'cascade' }),
    name: varchar('name', {length: 255}).notNull(),
    size: integer('size').notNull(),
    storageKey: text('storage_key').notNull().unique(),
}, (table) => [
    index('submission_files_submission_id_idx').on(table.submissionId),
]);

// ---- Quizzes ----

export const quizzes = pgTable('quizzes', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    // Quizzes in a module have to be passed to finish the course. Others only count for grades.
    moduleId: integer('module_id').references(() => modules.id, { onDelete: 'cascade' }),
    title: varchar('title', {length: 255}).notNull(),
    instructions: text('instructions').default('').notNull(),
    // A percentage of the points.
    passMark: integer('pass_mark').default(70).notNull(),
    // How long to wait after an attempt before the next one.
    retryWaitMinutes: integer('retry_wait_minutes').default(0).notNull(),
    // Empty means no limit, for all three of these.
    timeLimitMinutes: integer('time_limit_minutes'),
    maxAttempts: integer('max_attempts').default(1),
    closesAt: time('closes_at'),
    shuffle: boolean('shuffle').default(false).notNull(),
    status: workStatusEnum('status').default('draft').notNull(),
    ...timestamps
}, (table) => [
    index('quizzes_class_id_idx').on(table.classId),
    index('quizzes_module_id_idx').on(table.moduleId),
]);

/** A question in a quiz, or in a teacher's question bank. Reusing one makes a copy. */
export const questions = pgTable('questions', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    quizId: integer('quiz_id').references(() => quizzes.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id').references(() => user.id, { onDelete: 'cascade' }),
    type: questionTypeEnum('type').notNull(),
    prompt: text('prompt').notNull(),
    points: integer('points').default(1).notNull(),
    options: jsonb('options').$type<string[]>().default([]).notNull(),
    // Position in options. Empty for short answers, which the teacher marks.
    correctOption: integer('correct_option'),
    sampleAnswer: text('sample_answer'),
    position: integer('position').default(0).notNull(),
    ...timestamps
}, (table) => [
    index('questions_quiz_id_idx').on(table.quizId),
    index('questions_owner_id_idx').on(table.ownerId),
    check('questions_quiz_or_bank', sql`(${table.quizId} is null) <> (${table.ownerId} is null)`),
]);

export const quizAttempts = pgTable('quiz_attempts', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    quizId: integer('quiz_id').notNull().references(() => quizzes.id, { onDelete: 'cascade' }),
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    // Kept so the order stays the same when the page is reloaded.
    questionOrder: jsonb('question_order').$type<number[]>().notNull(),
    startedAt: time('started_at').notNull(),
    deadline: time('deadline'),
    // Stays empty if time ran out first. See isFinished in lib/quizzes.ts.
    submittedAt: time('submitted_at'),
}, (table) => [
    unique('quiz_attempts_quiz_id_student_id_number_unique').on(table.quizId, table.studentId, table.number),
    index('quiz_attempts_student_id_idx').on(table.studentId),
]);

export const attemptAnswers = pgTable('attempt_answers', {
    attemptId: integer('attempt_id').notNull().references(() => quizAttempts.id, { onDelete: 'cascade' }),
    questionId: integer('question_id').notNull().references(() => questions.id, { onDelete: 'cascade' }),
    choice: integer('choice'),
    text: text('text'),
    // Only for short answers. Other marks are worked out from the choice.
    points: marks('points'),
}, (table) => [
    primaryKey({ columns: [table.attemptId, table.questionId] }),
    index('attempt_answers_question_id_idx').on(table.questionId),
]);

/** One row per learner who finished a course. Kept if the course changes, or if they leave and come back. */
export const courseCompletions = pgTable('course_completions', {
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    completedAt: time('completed_at').defaultNow().notNull(),
}, (table) => [
    primaryKey({ columns: [table.studentId, table.classId] }),
    index('course_completions_class_id_idx').on(table.classId),
]);

/** Proof of a completed course. The names are copies, so it stays valid when the course changes. */
export const certificates = pgTable('certificates', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    // The number on the certificate, which is also in the address of its public page.
    code: varchar('code', {length: 20}).notNull().unique(),
    studentId: text('student_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    // Empty once the course is deleted.
    classId: integer('class_id').references(() => classes.id, { onDelete: 'set null' }),
    learnerName: text('learner_name').notNull(),
    courseName: varchar('course_name', {length: 255}).notNull(),
    issuedAt: time('issued_at').defaultNow().notNull(),
    // Set when an admin cancels it.
    revokedAt: time('revoked_at'),
}, (table) => [
    unique('certificates_student_id_class_id_unique').on(table.studentId, table.classId),
    index('certificates_class_id_idx').on(table.classId),
]);

// ---- Communication ----

// People can delete their account without tearing holes in a conversation, so their posts stay.
const author = () => text('author_id').references(() => user.id, { onDelete: 'set null' });

export const announcements = pgTable('announcements', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    authorId: author(),
    title: varchar('title', {length: 255}).notNull(),
    // Plain text, like everything people post in discussions.
    content: text('content').notNull(),
    createdAt: time('created_at').defaultNow().notNull(),
    editedAt: time('edited_at'),
}, (table) => [
    index('announcements_class_id_idx').on(table.classId),
]);

export const discussions = pgTable('discussions', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    authorId: author(),
    title: varchar('title', {length: 255}).notNull(),
    content: text('content').notNull(),
    // Only staff can post in a locked discussion.
    locked: boolean('locked').default(false).notNull(),
    createdAt: time('created_at').defaultNow().notNull(),
    editedAt: time('edited_at'),
    lastPostAt: time('last_post_at').defaultNow().notNull(),
}, (table) => [
    index('discussions_class_id_idx').on(table.classId),
]);

export const replies = pgTable('replies', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    discussionId: integer('discussion_id').notNull().references(() => discussions.id, { onDelete: 'cascade' }),
    authorId: author(),
    content: text('content').notNull(),
    createdAt: time('created_at').defaultNow().notNull(),
    editedAt: time('edited_at'),
}, (table) => [
    index('replies_discussion_id_idx').on(table.discussionId),
]);

export const notificationKindEnum = pgEnum('notification_kind', [
    'announcement', 'lesson', 'assignment', 'quiz', 'assignment_grade', 'quiz_grade',
    'assignment_due', 'quiz_due', 'discussion', 'reply',
]);

/** One thing to tell one person. See lib/notifications.ts. */
export const notifications = pgTable('notifications', {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    classId: integer('class_id').notNull().references(() => classes.id, { onDelete: 'cascade' }),
    kind: notificationKindEnum('kind').notNull(),
    // The id of the lesson, quiz, discussion and so on. Which table it's in depends on the kind.
    refId: integer('ref_id').notNull(),
    title: varchar('title', {length: 255}).notNull(),
    dueAt: time('due_at'),
    createdAt: time('created_at').defaultNow().notNull(),
    readAt: time('read_at'),
    emailedAt: time('emailed_at'),
}, (table) => [
    unique('notifications_user_id_kind_ref_id_unique').on(table.userId, table.kind, table.refId),
    index('notifications_user_id_created_at_idx').on(table.userId, table.createdAt),
    index('notifications_kind_ref_id_idx').on(table.kind, table.refId),
    index('notifications_class_id_idx').on(table.classId),
]);

/** How many summary emails went out on each UTC day, because Resend's limit is per UTC day. */
export const summaryDays = pgTable('summary_days', {
    day: date('day').primaryKey(),
    sent: integer('sent').default(0).notNull(),
});

export const departmentRelations = relations(departments, ({ many }) => ({ subjects: many(subjects) }));

export const subjectsRelations = relations(subjects, ({ one, many }) => ({
    department: one(departments, {
        fields: [subjects.departmentId],
        references: [departments.id],
    }),
    classes: many(classes)
}));

export const classesRelations = relations(classes, ({ one, many }) => ({
    subject: one(subjects, {
        fields: [classes.subjectId],
        references: [subjects.id],
    }),
    teacher: one(user, {
        fields: [classes.teacherId],
        references: [user.id],
    }),
    enrollments: many(enrollments)
}));

export const enrollmentsRelations = relations(enrollments, ({ one }) => ({
    student: one(user, {
        fields: [enrollments.studentId],
        references: [user.id],
    }),
    class: one(classes, {
        fields: [enrollments.classId],
        references: [classes.id],
    }),
}));

export type Department = typeof departments.$inferSelect;
export type NewDepartment = typeof departments.$inferInsert;

export type Subject = typeof subjects.$inferSelect;
export type NewSubject = typeof subjects.$inferInsert;

export type Class = typeof classes.$inferSelect;
export type NewClass = typeof classes.$inferInsert;

export type Enrollment = typeof enrollments.$inferSelect;
export type NewEnrollment = typeof enrollments.$inferInsert;

export type Module = typeof modules.$inferSelect;
export type Lesson = typeof lessons.$inferSelect;
export type LessonFile = typeof lessonFiles.$inferSelect;
export type Assignment = typeof assignments.$inferSelect;
export type Submission = typeof submissions.$inferSelect;
export type Quiz = typeof quizzes.$inferSelect;
export type Question = typeof questions.$inferSelect;
export type QuizAttempt = typeof quizAttempts.$inferSelect;
export type NotificationKind = (typeof notificationKindEnum.enumValues)[number];
