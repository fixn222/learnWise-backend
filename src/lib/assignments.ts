import { and, eq, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { assignmentFiles, assignments, classes, submissionFiles, submissions } from '../db/schema';
import { visibleTo, type CurrentUser, type Tx } from './class-access';
import { HttpError } from './http';

/** Students only see published assignments in classes they joined. */
const mayOpen = (id: number, currentUser: CurrentUser) =>
    and(
        eq(assignments.id, id),
        visibleTo(currentUser),
        currentUser.role === 'student' ? eq(assignments.status, 'published') : undefined
    );

export const findAssignment = async (id: number, currentUser: CurrentUser) => {
    const [found] = await db
        .select({ assignment: assignments, className: classes.name })
        .from(assignments)
        .innerJoin(classes, eq(assignments.classId, classes.id))
        .where(mayOpen(id, currentUser));
    if (!found) throw new HttpError(404, 'Assignment not found.');
    return found;
};

/** Staff lock it to change it. Students only stop it changing while they work on their own part. */
export const lockAssignment = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [found] = await tx
        .select({ assignment: assignments })
        .from(assignments)
        .innerJoin(classes, eq(assignments.classId, classes.id))
        .where(mayOpen(id, currentUser))
        .for(currentUser.role === 'student' ? 'share' : 'update', { of: assignments });
    if (!found) throw new HttpError(404, 'Assignment not found.');
    return found.assignment;
};

/** Finds or creates a student's submission, and locks it. */
export const lockSubmission = async (tx: Tx, assignmentId: number, studentId: string) => {
    await tx.insert(submissions).values({ assignmentId, studentId }).onConflictDoNothing();
    const [row] = await tx
        .select()
        .from(submissions)
        .where(and(eq(submissions.assignmentId, assignmentId), eq(submissions.studentId, studentId)))
        .for('update');
    return row!;
};

export const isLate = (submittedAt: Date | null, dueAt: Date | null) =>
    Boolean(submittedAt && dueAt && submittedAt > dueAt);

/** Stored files that go when these assignments go: the teacher's and the students'. */
const filesInAssignments = async (tx: Tx, where: SQL) => {
    await tx.select({ id: assignments.id }).from(assignments).where(where).for('update');
    const [attached, handedIn] = [
        await tx
            .select({ key: assignmentFiles.storageKey })
            .from(assignmentFiles)
            .innerJoin(assignments, eq(assignmentFiles.assignmentId, assignments.id))
            .where(where),
        await tx
            .select({ key: submissionFiles.storageKey })
            .from(submissionFiles)
            .innerJoin(submissions, eq(submissionFiles.submissionId, submissions.id))
            .innerJoin(assignments, eq(submissions.assignmentId, assignments.id))
            .where(where),
    ];
    return [...attached, ...handedIn].map((row) => row.key);
};

export const filesInAssignment = (tx: Tx, id: number) => filesInAssignments(tx, eq(assignments.id, id));
export const filesInClassAssignments = (tx: Tx, classId: number) =>
    filesInAssignments(tx, eq(assignments.classId, classId));

export const filesFromStudent = async (tx: Tx, studentId: string) => {
    await tx.select({ id: submissions.id }).from(submissions).where(eq(submissions.studentId, studentId)).for('update');
    const rows = await tx
        .select({ key: submissionFiles.storageKey })
        .from(submissionFiles)
        .innerJoin(submissions, eq(submissionFiles.submissionId, submissions.id))
        .where(eq(submissions.studentId, studentId));
    return rows.map((row) => row.key);
};
