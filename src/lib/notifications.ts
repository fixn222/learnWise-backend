import { and, asc, eq, inArray, notExists, notInArray, sql } from 'drizzle-orm';
import { enrollments, notifications, quizAttempts, replies, type NotificationKind } from '../db/schema';
import type { Tx } from './class-access';

type News = {
    kind: NotificationKind;
    refId: number;
    classId: number;
    title: string;
};

const MESSAGES: Record<NotificationKind, (title: string) => string> = {
    announcement: (title) => `Announcement: ${title}`,
    lesson: (title) => `New lesson: ${title}`,
    quiz: (title) => `New quiz: ${title}`,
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
                title: news.title, createdAt: sql`now()`, readAt: null, emailedAt: null,
            },
        });
};

export const notifyStudents = async (tx: Tx, news: News) => {
    const { kind, refId } = news;
    const students = await tx
        .select({ id: enrollments.studentId })
        .from(enrollments)
        .where(and(
            eq(enrollments.classId, news.classId),
            // A quiz can be published a second time, after some have started it.
            kind === 'quiz'
                ? notInArray(
                    enrollments.studentId,
                    tx.select({ id: quizAttempts.studentId }).from(quizAttempts).where(eq(quizAttempts.quizId, refId))
                )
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
    tx: Tx, kinds: NotificationKind[], refId: number, changes: { title: string }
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

type WorkState = { id: number; title: string; status: 'draft' | 'published' };

/** Tells students when a lesson or quiz is published, and keeps that up to date. */
export const workChanged = async (
    tx: Tx, kind: 'lesson' | 'quiz', classId: number, before: WorkState, after: WorkState
) => {
    if (before.title !== after.title) await correctNotifications(tx, [kind], after.id, { title: after.title });
    if (before.status === 'draft' && after.status === 'published') {
        await notifyStudents(tx, { kind, refId: after.id, classId, title: after.title });
    } else if (before.status === 'published' && after.status === 'draft') {
        await removeNotifications(tx, [kind], [after.id]);
    }
};
