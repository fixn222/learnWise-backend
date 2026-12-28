import { and, asc, desc, eq, exists, gt, gte, isNull, lt, min, notExists, notLike, or, sql, type SQL } from 'drizzle-orm';
import { env } from '../config/env';
import { db } from '../db';
import {
    assignments, classes, enrollments, notifications, questions, quizAttempts, quizzes, submissions, user,
} from '../db/schema';
import { EmailError, sendLinkEmail } from './email';
import { notificationText } from './notifications';

const HOUR = 60 * 60 * 1000;
// More than a day, so a reminder is always in time for one daily summary before the deadline.
const REMIND_BEFORE = 36 * HOUR;
const KEEP_FOR = 90 * 24 * HOUR;
const MAX_ITEMS = 20;
// Resend refuses more than a few emails a second.
const PAUSE_MS = env.RESEND_API_KEY ? 600 : 0;

/** Reminds students of work they haven't done yet. Safe to run often: each gets one reminder. */
export const createDeadlineReminders = async (now = new Date()) => {
    const soon = new Date(now.getTime() + REMIND_BEFORE);
    const active = eq(classes.status, 'active');

    const due = await db
        .select({
            userId: enrollments.studentId, classId: assignments.classId, refId: assignments.id,
            title: assignments.title, dueAt: assignments.dueAt,
        })
        .from(assignments)
        .innerJoin(classes, eq(assignments.classId, classes.id))
        .innerJoin(enrollments, eq(enrollments.classId, classes.id))
        .where(and(
            active, eq(assignments.status, 'published'), gt(assignments.dueAt, now), lt(assignments.dueAt, soon),
            notExists(db.select({ one: sql`1` }).from(submissions).where(and(
                eq(submissions.assignmentId, assignments.id), eq(submissions.studentId, enrollments.studentId),
                sql`(${submissions.submittedAt} is not null or ${submissions.grade} is not null)`
            )))
        ))
        .orderBy(asc(enrollments.studentId));

    const closing = await db
        .select({
            userId: enrollments.studentId, classId: quizzes.classId, refId: quizzes.id,
            title: quizzes.title, dueAt: quizzes.closesAt,
        })
        .from(quizzes)
        .innerJoin(classes, eq(quizzes.classId, classes.id))
        .innerJoin(enrollments, eq(enrollments.classId, classes.id))
        .where(and(
            active, eq(quizzes.status, 'published'), gt(quizzes.closesAt, now), lt(quizzes.closesAt, soon),
            exists(db.select({ one: sql`1` }).from(questions).where(eq(questions.quizId, quizzes.id))),
            notExists(db.select({ one: sql`1` }).from(quizAttempts).where(and(
                eq(quizAttempts.quizId, quizzes.id), eq(quizAttempts.studentId, enrollments.studentId)
            )))
        ))
        .orderBy(asc(enrollments.studentId));

    const rows = [
        ...due.map((row) => ({ ...row, kind: 'assignment_due' as const })),
        ...closing.map((row) => ({ ...row, kind: 'quiz_due' as const })),
    ];
    // In parts, because one query can only carry so many values.
    for (let i = 0; i < rows.length; i += 1000) {
        await db.insert(notifications).values(rows.slice(i, i + 1000)).onConflictDoNothing();
    }
};

const formatDue = (date: Date) =>
    date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: env.SCHOOL_TIME_ZONE });

/** Emails each person at most once a day about what they haven't read. */
export const sendSummaries = async (now = new Date(), limit = env.SUMMARY_DAILY_LIMIT) => {
    const zone = env.SCHOOL_TIME_ZONE;
    const hour = Number(new Intl.DateTimeFormat('en', { hour: 'numeric', hourCycle: 'h23', timeZone: zone }).format(now));
    if (hour < env.SUMMARY_HOUR) return;

    // Resend counts its daily limit from midnight UTC.
    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);
    const room = limit - (await db.$count(user, gte(user.summarySentAt, midnight)));
    if (room <= 0) return;

    const waiting: SQL = and(
        isNull(notifications.readAt), isNull(notifications.emailedAt),
        or(isNull(notifications.dueAt), gt(notifications.dueAt, now))
    )!;
    const day = (value: SQL) => sql`(${value} at time zone ${zone})::date`;
    const notToday = or(
        isNull(user.summarySentAt),
        sql`${day(sql`${user.summarySentAt}`)} < ${day(sql`${now.toISOString()}::timestamptz`)}`
    );

    // Whoever has waited longest goes first, so nobody is skipped every day by the limit.
    const people = await db
        .select({ id: user.id, name: user.name, email: user.email, previous: user.summarySentAt })
        .from(user)
        .innerJoin(notifications, eq(notifications.userId, user.id))
        .where(and(
            waiting, user.emailSummary, user.emailVerified, notToday,
            // Seeded accounts. Bounced emails would harm the school's sender reputation.
            notLike(user.email, '%@learnwise.test')
        ))
        .groupBy(user.id)
        .orderBy(asc(min(notifications.createdAt)), asc(user.id))
        .limit(room);

    for (const person of people) {
        // Claimed before sending, so two servers never email the same person.
        const [claimed] = await db
            .update(user)
            .set({ summarySentAt: now })
            .where(and(eq(user.id, person.id), user.emailSummary, notToday))
            .returning({ id: user.id });
        if (!claimed) continue;

        const news = await db
            .select({
                id: notifications.id, kind: notifications.kind, title: notifications.title,
                dueAt: notifications.dueAt, className: classes.name, createdAt: notifications.createdAt,
            })
            .from(notifications)
            .innerJoin(classes, eq(notifications.classId, classes.id))
            .where(and(eq(notifications.userId, person.id), waiting))
            .orderBy(desc(notifications.createdAt), desc(notifications.id));
        if (news.length === 0) continue;

        const items = news.slice(0, MAX_ITEMS).map(({ kind, title, className, dueAt }) =>
            `${notificationText(kind, title)} (${className}${dueAt ? `, due ${formatDue(dueAt)}` : ''})`);
        if (news.length > MAX_ITEMS) items.push(`and ${news.length - MAX_ITEMS} more`);

        try {
            await sendLinkEmail({
                to: person.email,
                subject: news.length === 1 ? 'You have 1 update in LearnWise' : `You have ${news.length} updates in LearnWise`,
                intro: `Hi ${person.name}, here is what's new in your classes.`,
                items,
                action: 'See your notifications',
                url: `${env.FRONTEND_URL}/notifications`,
                footer: "You get this at most once a day. To stop it, open Notifications in LearnWise and turn off the daily email.",
            });
        } catch (e) {
            console.error('Failed to send a daily summary:', e);
            if (e instanceof EmailError && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 401 && e.status !== 403) {
                // Something about this person's email. They're tried again tomorrow.
                continue;
            }
            // The limit is reached or Resend can't be used, so the others would fail too.
            await db.update(user).set({ summarySentAt: person.previous }).where(eq(user.id, person.id));
            return;
        }

        // A notification renewed while we were sending stays unsent.
        for (const { id, createdAt } of news) {
            await db
                .update(notifications)
                .set({ emailedAt: now })
                .where(and(eq(notifications.id, id), sql`date_trunc('milliseconds', ${notifications.createdAt}) = ${createdAt.toISOString()}::timestamptz`));
        }
        if (PAUSE_MS) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
};

const removeOld = (now = new Date()) =>
    db.delete(notifications).where(lt(notifications.createdAt, new Date(now.getTime() - KEEP_FOR)));

/** Hourly rather than more often, so a serverless database such as Neon can sleep in between. */
export const startNotificationJob = () => {
    let isRunning = false;
    const run = async () => {
        if (isRunning) return;
        isRunning = true;
        try {
            await createDeadlineReminders();
            await sendSummaries();
            await removeOld();
        } catch (e) {
            console.error('The notification job failed:', e);
        } finally {
            isRunning = false;
        }
    };
    // Also soon after starting, to catch up if the server was asleep.
    setTimeout(run, 10_000).unref();
    setInterval(run, HOUR).unref();
};
