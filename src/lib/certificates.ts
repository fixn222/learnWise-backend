import { randomInt } from 'node:crypto';
import { and, eq, isNull, sql, type AnyColumn } from 'drizzle-orm';
import { env } from '../config/env';
import { db } from '../db';
import { certificates, classes, user } from '../db/schema';
import { sendInBackground } from './email';

// No 0/O or 1/I/L, so numbers are easy to read and type.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Such as LW-7KQM-X2PD-9HTB. Far too many to guess, because the page shows someone's name. */
const createCode = () => {
    const block = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    return `LW-${block()}-${block()}-${block()}`;
};

export const certificateUrl = (code: string) => `${env.FRONTEND_URL}/certificates/${code}`;

/**
 * Gives a learner their certificate for a course they completed, and emails them. Only once: it does
 * nothing if they have one, also if it was cancelled. The names are copied, so it stays the same when
 * the course is changed or deleted, or when they rename their account.
 */
export const issueCertificate = async (classId: number, studentId: string) => {
    const [found] = await db
        .select({ learnerName: user.name, email: user.email, courseName: classes.name })
        .from(user)
        .innerJoin(classes, eq(classes.id, classId))
        .where(eq(user.id, studentId));
    if (!found) return;
    const { email, ...names } = found;
    const [created] = await db
        .insert(certificates)
        .values({ ...names, code: createCode(), classId, studentId })
        .onConflictDoNothing({ target: [certificates.studentId, certificates.classId] })
        .returning();
    if (!created) return;
    sendInBackground({
        to: email,
        subject: `Your certificate for ${created.courseName}`,
        intro: `Congratulations, ${created.learnerName}! You completed ${created.courseName} and earned a badge and a certificate. You can download it, or share the link with anyone who wants to check it.`,
        action: 'See your certificate',
        url: certificateUrl(created.code),
        footer: `Certificate number ${created.code}. You got this email because you completed a course on LearnWise.`,
    });
};

/** The number of a learner's valid certificate for a course, for use in a query. */
export const certificateCode = (classId: number | AnyColumn, studentId: string) =>
    sql<string | null>`(
        select ${certificates.code} from ${certificates}
        where ${and(eq(certificates.studentId, studentId), isNull(certificates.revokedAt))}
            and ${certificates.classId} = ${classId}
    )`;
