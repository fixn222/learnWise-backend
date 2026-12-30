import { and, eq, inArray, sql, type AnyColumn } from 'drizzle-orm';
import { db } from '../db';
import { classes, lessonFiles, lessonProgress, lessons, modules } from '../db/schema';
import { visibleTo, type CurrentUser, type Tx } from './class-access';
import { HttpError } from './http';

const publishedInClass = (classId: number | AnyColumn) => sql`
    from ${lessons} inner join ${modules} on ${modules.id} = ${lessons.moduleId}
    where ${modules.classId} = ${classId} and ${lessons.status} = 'published'`;

export const publishedLessonCount = (classId: number | AnyColumn) =>
    sql<number>`(select count(*) ${publishedInClass(classId)})`.mapWith(Number);

/** Published lessons this student has completed. Lessons turned back into drafts don't count. */
export const completedLessonCount = (classId: number | AnyColumn, studentId: string | AnyColumn) =>
    sql<number>`(select count(*) ${publishedInClass(classId)} and exists (
        select 1 from ${lessonProgress}
        where ${lessonProgress.lessonId} = ${lessons.id} and ${lessonProgress.studentId} = ${studentId}
    ))`.mapWith(Number);

/** Where "Continue learning" goes: the first published lesson this student hasn't completed. */
export const nextLessonId = (classId: AnyColumn, studentId: string) =>
    sql<number | null>`(select ${lessons.id} ${publishedInClass(classId)} and not exists (
        select 1 from ${lessonProgress}
        where ${lessonProgress.lessonId} = ${lessons.id} and ${lessonProgress.studentId} = ${studentId}
    ) order by ${modules.position}, ${modules.id}, ${lessons.position}, ${lessons.id} limit 1)`;

/**
 * Finds a lesson the user may open. Students only see published lessons in classes they joined;
 * anything else looks like it doesn't exist.
 */
export const findLesson = async (id: number, currentUser: CurrentUser) => {
    const [found] = await db
        .select({ lesson: lessons, module: modules, className: classes.name })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .innerJoin(classes, eq(modules.classId, classes.id))
        .where(
            and(
                eq(lessons.id, id),
                visibleTo(currentUser),
                currentUser.role === 'student' ? eq(lessons.status, 'published') : undefined
            )
        );
    if (!found) throw new HttpError(404, 'Lesson not found.');
    return found;
};

/** Locks a module in a class the user manages. */
export const lockModule = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [row] = await tx
        .select({ module: modules })
        .from(modules)
        .innerJoin(classes, eq(modules.classId, classes.id))
        .where(and(eq(modules.id, id), visibleTo(currentUser)))
        .for('update', { of: modules });
    if (!row) throw new HttpError(404, 'Module not found.');
    return row.module;
};

/** Locks a lesson in a class the user manages. */
export const lockLesson = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [row] = await tx
        .select({ lesson: lessons })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .innerJoin(classes, eq(modules.classId, classes.id))
        .where(and(eq(lessons.id, id), visibleTo(currentUser)))
        .for('update', { of: lessons });
    if (!row) throw new HttpError(404, 'Lesson not found.');
    return row.lesson;
};

const storageKeys = async (tx: Tx, lessonIds: number[]) => {
    if (lessonIds.length === 0) return [];
    const rows = await tx
        .select({ key: lessonFiles.storageKey })
        .from(lessonFiles)
        .where(inArray(lessonFiles.lessonId, lessonIds));
    return rows.map((row) => row.key);
};

// These lock the lessons first, so a file can't be attached between listing and deleting.
export const filesInLesson = async (tx: Tx, lessonId: number) => {
    await tx.select({ id: lessons.id }).from(lessons).where(eq(lessons.id, lessonId)).for('update');
    return storageKeys(tx, [lessonId]);
};

export const filesInModule = async (tx: Tx, moduleId: number) => {
    const rows = await tx.select({ id: lessons.id }).from(lessons).where(eq(lessons.moduleId, moduleId)).for('update');
    return storageKeys(tx, rows.map((row) => row.id));
};

export const filesInClass = async (tx: Tx, classId: number) => {
    const rows = await tx
        .select({ id: lessons.id })
        .from(lessons)
        .innerJoin(modules, eq(lessons.moduleId, modules.id))
        .where(eq(modules.classId, classId))
        .for('update');
    return storageKeys(tx, rows.map((row) => row.id));
};
