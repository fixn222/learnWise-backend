import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { classes, enrollments, user } from '../db/schema';
import { HttpError } from './http';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type CurrentUser = NonNullable<Express.Request['user']>;

/** The classes this user may see: admins all, teachers their own, students the ones they joined. */
export const visibleTo = (currentUser: CurrentUser): SQL | undefined => {
    if (currentUser.role === 'admin') return undefined;
    if (currentUser.role === 'teacher') return eq(classes.teacherId, currentUser.id);
    return inArray(
        classes.id,
        db.select({ id: enrollments.classId }).from(enrollments).where(eq(enrollments.studentId, currentUser.id))
    );
};

/** Checks again that someone may join, in case an admin is changing their role right now. */
export const lockStudent = async (tx: Tx, id: string) => {
    const [student] = await tx
        .select({ id: user.id })
        .from(user)
        .where(and(eq(user.id, id), eq(user.role, 'student')))
        .for('share');
    if (!student) throw new HttpError(403, 'Only learners can join courses.');
};

export const findClass = async (id: number, currentUser: CurrentUser) => {
    const [row] = await db.select().from(classes).where(and(eq(classes.id, id), visibleTo(currentUser)));
    if (!row) throw new HttpError(404, 'Class not found.');
    return row;
};

/** Locks a class the current user may manage. Other people's classes look like they don't exist. */
export const lockClass = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [row] = await tx.select().from(classes).where(and(eq(classes.id, id), visibleTo(currentUser))).for('update');
    if (!row) throw new HttpError(404, 'Class not found.');
    return row;
};
