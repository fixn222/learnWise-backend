import { and, asc, eq, inArray, isNotNull, notExists, notInArray, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
    assignments, enrollments, notifications, quizAttempts, quizzes, replies, submissions, type NotificationKind,
} from '../db/schema';
import type { Tx } from './class-access';

type News = {
    kind: NotificationKind;
    refId: number;
    classId: number;
    title: string;
    dueAt?: Date | null;
};

const MESSAGES: Record<NotificationKind, (title: string) => string> = {
    announcement: (title) => `Announcement: ${title}`,
    lesson: (title) => `New lesson: ${title}`,
    assignment: (title) => `New assignment: ${title}`,
    quiz: (title) => `New quiz: ${title}`,
    assignment_grade: (title) => `Graded: ${title}`,
    quiz_grade: (title) => `Marked: ${title}`,
    assignment_due: (title) => `Due soon: ${title}`,
    quiz_due: (title) => `Closing soon: ${title}`,
    discussion: (title) => `New discussion: ${title}`,
    reply: (title) => `New replies in: ${title}`,
};

export const notificationText = (kind: NotificationKind, title: string) => MESSAGES[kind](title);

/**
 * Tells people something, as part of the change it's about. Someone who was already told gets the
 * same notification again as unread, so ten replies don't become ten notifications.
 */
export const notify = async (tx: Tx, userIds: string[], news: News) => {
    if (userIds.length === 0) return;
    // Always in the same order, so two of these at once can't wait for each other forever.
    const people = [...new Set(userIds)].sort();
    await tx
        .insert(notifications)
        .values(people.map((userId) => ({ ...news, userId })))
        .onConflictDoUpdate({
            target: [notifications.userId, notifications.kind, notifications.refId],
            set: {
                title: news.title, dueAt: news.dueAt ?? null,
                createdAt: sql`now()`, readAt: null, emailedAt: null,
            },
        });
};

/** Students who have nothing left to do for this work: they handed it in, were graded, or started the quiz. */
export const studentsDoneWith = (tx: Tx, kind: 'assignment' | 'quiz', id: number) =>
    kind === 'assignment'
        ? tx
            .select({ id: submissions.studentId })
            .from(submissions)
            .where(and(
                eq(submissions.assignmentId, id),
                or(isNotNull(submissions.submittedAt), isNotNull(submissions.grade))
            ))
        : tx.select({ id: quizAttempts.studentId }).from(quizAttempts).where(eq(quizAttempts.quizId, id));

/** Grades of work that's back in draft are kept, but not shown or emailed until it's published again. */
export const isOpenable = () => and(
    notExists(db.select({ one: sql`1` }).from(assignments).where(and(
        eq(notifications.kind, 'assignment_grade'), eq(assignments.id, notifications.refId), eq(assignments.status, 'draft')
    ))),
    notExists(db.select({ one: sql`1` }).from(quizzes).where(and(
        eq(notifications.kind, 'quiz_grade'), eq(quizzes.id, notifications.refId), eq(quizzes.status, 'draft')
    )))
);

export const notifyStudents = async (tx: Tx, news: News) => {
    const { kind, refId } = news;
    const students = await tx
        .select({ id: enrollments.studentId })
        .from(enrollments)
        .where(and(
            eq(enrollments.classId, news.classId),
            // Work can be published a second time, after some have done it.
            kind === 'assignment' || kind === 'quiz'
                ? notInArray(enrollments.studentId, studentsDoneWith(tx, kind, refId))
                : undefined
        ))
        .orderBy(asc(enrollments.studentId));
    await notify(tx, students.map((student) => student.id), news);
};

/** For things that are gone, so nobody follows a dead link. */
export const removeNotifications = async (tx: Tx, kinds: NotificationKind[], refIds: number[], userId?: string) => {
    if (refIds.length === 0) return;
    await tx.delete(notifications).where(and(
        inArray(notifications.kind, kinds),
        inArray(notifications.refId, refIds),
        userId ? eq(notifications.userId, userId) : undefined
    ));
};

/** Keeps what people were already told correct, without telling them again. */
export const correctNotifications = async (
    tx: Tx, kinds: NotificationKind[], refId: number, changes: { title?: string; dueAt?: Date | null }
) => {
    await tx.update(notifications).set(changes)
        .where(and(inArray(notifications.kind, kinds), eq(notifications.refId, refId)));
};

/** For someone who can't open the class any more. */
export const forgetClass = async (tx: Tx, classId: number, userId: string) => {
    await tx.delete(notifications).where(and(eq(notifications.classId, classId), eq(notifications.userId, userId)));
};

/** For an admin who gets another role, and can't open every class any more. */
export const forgetAllClasses = async (tx: Tx, userId: string) => {
    await tx.delete(notifications).where(eq(notifications.userId, userId));
};

/** After a reply is deleted: nobody should hear about replies when only their own are left. */
export const forgetDeletedReplies = async (tx: Tx, discussionId: number) => {
    await tx.delete(notifications).where(and(
        eq(notifications.kind, 'reply'),
        eq(notifications.refId, discussionId),
        notExists(tx.select({ one: sql`1` }).from(replies).where(and(
            eq(replies.discussionId, discussionId),
            sql`${replies.authorId} is distinct from ${notifications.userId}`
        )))
    ));
};

type WorkState = { id: number; title: string; status: 'draft' | 'published'; dueAt?: Date | null };

/** Tells students when a lesson, assignment or quiz is published, and keeps that up to date. */
export const workChanged = async (
    tx: Tx, kind: 'lesson' | 'assignment' | 'quiz', classId: number, before: WorkState, after: WorkState
) => {
    const reminder: NotificationKind[] = kind === 'lesson' ? [] : [`${kind}_due`];
    const grade: NotificationKind[] = kind === 'lesson' ? [] : [`${kind}_grade`];
    if (before.title !== after.title) {
        await correctNotifications(tx, [kind, ...reminder, ...grade], after.id, { title: after.title });
    }
    if (before.status === 'draft' && after.status === 'published') {
        await notifyStudents(tx, { kind, refId: after.id, classId, title: after.title, dueAt: after.dueAt ?? null });
    } else if (before.status === 'published' && after.status === 'draft') {
        // Grades stay, hidden by isOpenable, so nobody misses theirs when this is published again.
        await removeNotifications(tx, [kind, ...reminder], [after.id]);
    } else if (after.status === 'published') {
        if (before.dueAt?.getTime() !== after.dueAt?.getTime()) {
            await correctNotifications(tx, [kind], after.id, { dueAt: after.dueAt ?? null });
            // They get a new reminder when the new deadline is near.
            await removeNotifications(tx, reminder, [after.id]);
        }
    }
};
