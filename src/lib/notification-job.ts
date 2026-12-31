import { and, asc, desc, eq, isNull, lt, min, notLike, or, sql, type SQL } from 'drizzle-orm';
import { env } from '../config/env';
import { db } from '../db';
import { classes, notifications, summaryDays, user } from '../db/schema';
import { EmailError, sendLinkEmail } from './email';
import { notificationText } from './notifications';

const HOUR = 60 * 60 * 1000;
const KEEP_FOR = 90 * 24 * HOUR;
const MAX_ITEMS = 20;
// Resend refuses more than a few emails a second.
const PAUSE_MS = env.RESEND_API_KEY ? 600 : 0;

const utcDay = (date: Date) => date.toISOString().slice(0, 10);

/** Codes for failures before the request could reach Resend. */
const NEVER_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

/** After a timeout, for example, Resend may have sent the email anyway. */
const mayHaveBeenSent = (e: unknown) => {
    if (e instanceof EmailError) return false;
    const cause = e instanceof Error ? (e.cause as { code?: string } | undefined) : undefined;
    return !NEVER_SENT.includes(cause?.code ?? '');
};

/** Emails each person at most once a day about what they haven't read. */
export const sendSummaries = async (now = new Date(), limit = env.SUMMARY_DAILY_LIMIT) => {
    const zone = env.SCHOOL_TIME_ZONE;
    const hour = Number(new Intl.DateTimeFormat('en', { hour: 'numeric', hourCycle: 'h23', timeZone: zone }).format(now));
    if (hour < env.SUMMARY_HOUR) return;

    // Resend counts its daily limit from midnight UTC, which can be in the middle of the day.
    const today = eq(summaryDays.day, utcDay(now));
    const [usage] = await db.select().from(summaryDays).where(today);
    const room = limit - (usage?.sent ?? 0);
    if (room <= 0) return;

    const waiting: SQL = and(
        isNull(notifications.readAt), isNull(notifications.emailedAt),
        eq(classes.status, 'active')
    )!;
    const day = (value: SQL) => sql`(${value} at time zone ${zone})::date`;
    const notToday = or(
        isNull(user.summarySentAt),
        sql`${day(sql`${user.summarySentAt}`)} < ${day(sql`${now.toISOString()}::timestamptz`)}`
    );

    // Whoever was emailed longest ago goes first, so nobody is skipped every day by the limit.
    const people = await db
        .select({ id: user.id, name: user.name, email: user.email, previous: user.summarySentAt })
        .from(user)
        .innerJoin(notifications, eq(notifications.userId, user.id))
        .innerJoin(classes, eq(notifications.classId, classes.id))
        .where(and(
            waiting, user.emailSummary, user.emailVerified, notToday,
            // Seeded accounts. Bounced emails would harm the site's sender reputation.
            notLike(user.email, '%@learnwise.test')
        ))
        .groupBy(user.id)
        .orderBy(sql`${user.summarySentAt} asc nulls first`, asc(min(notifications.createdAt)), asc(user.id))
        .limit(room);

    for (const person of people) {
        const news = await db
            .select({
                id: notifications.id, kind: notifications.kind, title: notifications.title,
                className: classes.name, createdAt: notifications.createdAt,
            })
            .from(notifications)
            .innerJoin(classes, eq(notifications.classId, classes.id))
            .where(and(eq(notifications.userId, person.id), waiting))
            .orderBy(desc(notifications.createdAt), desc(notifications.id));
        if (news.length === 0) continue;

        // Claimed and counted before sending, so two servers never email the same person or
        // go over the limit together.
        const claim = await db.transaction(async (tx) => {
            const isPerson = eq(user.id, person.id);
            const [claimed] = await tx
                .update(user)
                .set({ summarySentAt: now })
                .where(and(isPerson, user.emailSummary, notToday))
                .returning({ id: user.id });
            if (!claimed) return 'taken';
            const [counted] = await tx
                .insert(summaryDays)
                .values({ day: utcDay(now), sent: 1 })
                .onConflictDoUpdate({
                    target: summaryDays.day,
                    set: { sent: sql`${summaryDays.sent} + 1` },
                    setWhere: lt(summaryDays.sent, limit),
                })
                .returning();
            if (counted) return 'ours';
            await tx.update(user).set({ summarySentAt: person.previous }).where(isPerson);
            return 'full';
        });
        if (claim === 'full') return;
        if (claim === 'taken') continue;

        const items = news.slice(0, MAX_ITEMS).map(({ kind, title, className }) =>
            `${notificationText(kind, title)} (${className})`);
        if (news.length > MAX_ITEMS) items.push(`and ${news.length - MAX_ITEMS} more`);

        try {
            await sendLinkEmail({
                to: person.email,
                subject: news.length === 1 ? 'You have 1 update in LearnWise' : `You have ${news.length} updates in LearnWise`,
                intro: `Hi ${person.name}, here is what's new in your courses.`,
                items,
                action: 'See your notifications',
                url: `${env.FRONTEND_URL}/notifications`,
                footer: "You get this at most once a day. To stop it, open Notifications in LearnWise and turn off the daily email.",
            });
        } catch (e) {
            console.error('Failed to send a daily summary:', e);
            // Something about this person's email. They're tried again tomorrow.
            if (e instanceof EmailError && e.isAboutThisEmail) continue;
            // The limit is reached or Resend can't be used, so the others would fail too.
            // Someone who may have got the email keeps their claim, or they'd get it twice today.
            if (!mayHaveBeenSent(e)) {
                await db.transaction(async (tx) => {
                    await tx.update(user).set({ summarySentAt: person.previous }).where(eq(user.id, person.id));
                    await tx.update(summaryDays).set({ sent: sql`${summaryDays.sent} - 1` }).where(today);
                });
            }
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
            for (const step of [sendSummaries, removeOld]) {
                try {
                    await step();
                } catch (e) {
                    // The other steps don't depend on this one.
                    console.error('Part of the notification job failed:', e);
                }
            }
        } finally {
            isRunning = false;
        }
    };
    // Also soon after starting, to catch up if the server was asleep.
    setTimeout(run, 10_000).unref();
    setInterval(run, HOUR).unref();
};
