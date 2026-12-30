import express, { type NextFunction, type Request, type Response } from 'express';
import { and, asc, eq, inArray, max } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import {
    assignmentFiles, assignments, enrollments, submissionFiles, submissions, user, workStatusEnum,
} from '../db/schema';
import { filesInAssignment, findAssignment, isLate, lockAssignment, lockSubmission } from '../lib/assignments';
import { lockClass, type Tx } from '../lib/class-access';
import { MAX_FILE_BYTES } from '../lib/file-types';
import { HttpError, parseId } from '../lib/http';
import { cleanLessonHtml } from '../lib/lesson-content';
import { notify, removeNotifications, workChanged } from '../lib/notifications';
import { removeStoredFiles } from '../lib/storage';
import { receiveFile, saveUpload, sendFile } from '../lib/uploads';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin', 'teacher');
const student = requireRole('student');

const MAX_FILES = 20;

const title = z.string().trim().min(2).max(255);
const assignmentSchema = z
    .object({
        title,
        instructions: z.string().max(200_000).transform(cleanLessonHtml),
        points: z.number().int().min(1).max(1000),
        dueAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).nullable(),
        status: z.enum(workStatusEnum.enumValues),
    })
    .partial();

const fileColumns = { id: assignmentFiles.id, name: assignmentFiles.name, size: assignmentFiles.size };
const submissionFileColumns = { id: submissionFiles.id, name: submissionFiles.name, size: submissionFiles.size };

// ---- Assignments ----

router.post('/classes/:id/assignments', staff, async (req, res) => {
    const classId = parseId(req.params.id);
    const body = z.object({ title }).parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockClass(tx, classId, req.user!);
        const [row] = await tx.insert(assignments).values({ ...body, classId }).returning();
        return row;
    });

    res.status(201).json({ data });
});

router.get('/assignments/:id', async (req, res) => {
    const currentUser = req.user!;
    const { assignment, className } = await findAssignment(parseId(req.params.id), currentUser);

    const files = await db
        .select(fileColumns)
        .from(assignmentFiles)
        .where(eq(assignmentFiles.assignmentId, assignment.id))
        .orderBy(asc(assignmentFiles.id));

    let own = {};
    if (currentUser.role === 'student') {
        const [submission] = await db
            .select()
            .from(submissions)
            .where(and(eq(submissions.assignmentId, assignment.id), eq(submissions.studentId, currentUser.id)));
        own = {
            submission: submission
                ? {
                    content: submission.content,
                    submittedAt: submission.submittedAt,
                    grade: submission.grade,
                    feedback: submission.feedback,
                    late: isLate(submission.submittedAt, assignment.dueAt),
                    files: await db
                        .select(submissionFileColumns)
                        .from(submissionFiles)
                        .where(eq(submissionFiles.submissionId, submission.id))
                        .orderBy(asc(submissionFiles.id)),
                }
                : null,
        };
    }

    res.json({ data: { ...assignment, files, class: { id: assignment.classId, name: className }, ...own } });
});

router.patch('/assignments/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = assignmentSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        const before = await lockAssignment(tx, id, req.user!);
        if (body.points) {
            const [best] = await tx
                .select({ grade: max(submissions.grade) })
                .from(submissions)
                .where(eq(submissions.assignmentId, id));
            if (Number(best?.grade ?? 0) > body.points) {
                throw new HttpError(409, `points: someone already has a grade of ${best!.grade}. Change that first.`);
            }
        }
        const [row] = await tx.update(assignments).set(body).where(eq(assignments.id, id)).returning();
        await workChanged(tx, 'assignment', before.classId, before, row!);
        return row;
    });

    res.json({ data });
});

router.delete('/assignments/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);

    const { data, files } = await db.transaction(async (tx) => {
        const data = await lockAssignment(tx, id, req.user!);
        const files = await filesInAssignment(tx, id);
        await removeNotifications(tx, ['assignment', 'assignment_due', 'assignment_grade'], [id]);
        await tx.delete(assignments).where(eq(assignments.id, id));
        return { data, files };
    });
    await removeStoredFiles(files);

    res.json({ data });
});

// ---- Files from the teacher ----

/** Runs before the upload is read, so strangers can't make the server buffer large files. */
const canOpen = async (req: Request<{ id: string }>, _res: Response, next: NextFunction) => {
    await findAssignment(parseId(req.params.id), req.user!);
    next();
};

router.post(
    '/assignments/:id/files',
    staff,
    canOpen,
    ...receiveFile(MAX_FILE_BYTES),
    async (req: Request<{ id: string }>, res: Response) => {
        const assignmentId = parseId(req.params.id);
        const data = await saveUpload(req, async (tx, file) => {
            await lockAssignment(tx, assignmentId, req.user!);
            if ((await tx.$count(assignmentFiles, eq(assignmentFiles.assignmentId, assignmentId))) >= MAX_FILES) {
                throw new HttpError(409, `An assignment can have up to ${MAX_FILES} files.`);
            }
            const [row] = await tx.insert(assignmentFiles).values({ assignmentId, ...file }).returning(fileColumns);
            return row;
        });
        res.status(201).json({ data });
    }
);

const findAssignmentFile = async (id: number) => {
    const [file] = await db.select().from(assignmentFiles).where(eq(assignmentFiles.id, id));
    if (!file) throw new HttpError(404, 'File not found.');
    return file;
};

router.get('/assignment-files/:id', async (req, res) => {
    const file = await findAssignmentFile(parseId(req.params.id));
    await findAssignment(file.assignmentId, req.user!);
    await sendFile(res, file);
});

router.delete('/assignment-files/:id', staff, async (req, res) => {
    const file = await findAssignmentFile(parseId(req.params.id));
    await db.transaction(async (tx) => {
        await lockAssignment(tx, file.assignmentId, req.user!);
        await tx.delete(assignmentFiles).where(eq(assignmentFiles.id, file.id));
    });
    await removeStoredFiles([file.storageKey]);
    res.json({ data: { id: file.id } });
});

// ---- Students' work ----

/** Locks the student's own submission, and refuses if it can't be changed any more. */
const lockOwnDraft = async (tx: Tx, assignmentId: number, currentUser: NonNullable<Request['user']>) => {
    await lockAssignment(tx, assignmentId, currentUser);
    const submission = await lockSubmission(tx, assignmentId, currentUser.id);
    if (submission.grade !== null) throw new HttpError(409, 'This has already been graded.');
    if (submission.submittedAt) throw new HttpError(409, "You've already handed this in. Take it back to change it.");
    return submission;
};

// Saves the text, and hands everything in if `handIn` is true. Late work is accepted, and marked late.
router.patch('/assignments/:id/submission', student, async (req, res) => {
    const assignmentId = parseId(req.params.id);
    const { content, handIn } = z
        .object({ content: z.string().trim().max(50_000), handIn: z.boolean().default(false) })
        .parse(req.body);

    const data = await db.transaction(async (tx) => {
        const { id } = await lockOwnDraft(tx, assignmentId, req.user!);
        if (handIn && !content && !(await tx.$count(submissionFiles, eq(submissionFiles.submissionId, id)))) {
            throw new HttpError(400, 'Write something or add a file before handing in.');
        }
        const [row] = await tx
            .update(submissions)
            .set({ content, ...(handIn ? { submittedAt: new Date() } : {}) })
            .where(eq(submissions.id, id))
            .returning({ content: submissions.content, submittedAt: submissions.submittedAt });
        if (handIn) await removeNotifications(tx, ['assignment_due'], [assignmentId], req.user!.id);
        return row;
    });

    res.json({ data });
});

router.post('/assignments/:id/submission/take-back', student, async (req, res) => {
    const assignmentId = parseId(req.params.id);
    await db.transaction(async (tx) => {
        await lockAssignment(tx, assignmentId, req.user!);
        const submission = await lockSubmission(tx, assignmentId, req.user!.id);
        if (submission.grade !== null) throw new HttpError(409, 'This has already been graded.');
        await tx.update(submissions).set({ submittedAt: null }).where(eq(submissions.id, submission.id));
    });
    res.json({ data: { id: assignmentId } });
});

router.post(
    '/assignments/:id/submission/files',
    student,
    canOpen,
    ...receiveFile(MAX_FILE_BYTES),
    async (req: Request<{ id: string }>, res: Response) => {
        const assignmentId = parseId(req.params.id);
        const data = await saveUpload(req, async (tx, file) => {
            const { id } = await lockOwnDraft(tx, assignmentId, req.user!);
            if ((await tx.$count(submissionFiles, eq(submissionFiles.submissionId, id))) >= MAX_FILES) {
                throw new HttpError(409, `You can hand in up to ${MAX_FILES} files.`);
            }
            const [row] = await tx
                .insert(submissionFiles)
                .values({ submissionId: id, ...file })
                .returning(submissionFileColumns);
            return row;
        });
        res.status(201).json({ data });
    }
);

const findSubmissionFile = async (id: number) => {
    const [found] = await db
        .select({ file: submissionFiles, submission: submissions })
        .from(submissionFiles)
        .innerJoin(submissions, eq(submissionFiles.submissionId, submissions.id))
        .where(eq(submissionFiles.id, id));
    if (!found) throw new HttpError(404, 'File not found.');
    return found;
};

// Students open their own files. Teachers open them once they're handed in.
router.get('/submission-files/:id', async (req, res) => {
    const currentUser = req.user!;
    const { file, submission } = await findSubmissionFile(parseId(req.params.id));
    const allowed = currentUser.role === 'student' ? submission.studentId === currentUser.id : submission.submittedAt;
    if (!allowed) throw new HttpError(404, 'File not found.');
    await findAssignment(submission.assignmentId, currentUser);
    await sendFile(res, file);
});

router.delete('/submission-files/:id', student, async (req, res) => {
    const { file, submission } = await findSubmissionFile(parseId(req.params.id));
    if (submission.studentId !== req.user!.id) throw new HttpError(404, 'File not found.');
    await db.transaction(async (tx) => {
        await lockOwnDraft(tx, submission.assignmentId, req.user!);
        await tx.delete(submissionFiles).where(eq(submissionFiles.id, file.id));
    });
    await removeStoredFiles([file.storageKey]);
    res.json({ data: { id: file.id } });
});

// ---- Grading ----

// Everyone in the class, including students who haven't handed anything in.
router.get('/assignments/:id/submissions', staff, async (req, res) => {
    const { assignment } = await findAssignment(parseId(req.params.id), req.user!);

    const rows = await db
        .select({ student: { id: user.id, name: user.name, email: user.email }, submission: submissions })
        .from(enrollments)
        .innerJoin(user, eq(enrollments.studentId, user.id))
        .leftJoin(submissions, and(eq(submissions.studentId, user.id), eq(submissions.assignmentId, assignment.id)))
        .where(eq(enrollments.classId, assignment.classId))
        .orderBy(asc(user.name), asc(user.id));

    // Drafts stay private, so their text and files are left out.
    const handedIn = rows.flatMap((row) => (row.submission?.submittedAt ? [row.submission.id] : []));
    const files = handedIn.length
        ? await db
            .select({ ...submissionFileColumns, submissionId: submissionFiles.submissionId })
            .from(submissionFiles)
            .where(inArray(submissionFiles.submissionId, handedIn))
            .orderBy(asc(submissionFiles.id))
        : [];

    const data = rows.map(({ student, submission }) => ({
        ...student,
        submittedAt: submission?.submittedAt ?? null,
        late: isLate(submission?.submittedAt ?? null, assignment.dueAt),
        content: submission?.submittedAt ? submission.content : '',
        grade: submission?.grade ?? null,
        feedback: submission?.feedback ?? '',
        files: files
            .filter((file) => file.submissionId === submission?.id)
            .map(({ submissionId, ...file }) => file),
    }));

    res.json({ data });
});

// Works without a submission too, for example to give zero or to grade work done on paper.
// A grade of null removes the grade, so the student can change their work again.
router.patch('/assignments/:id/grades/:studentId', staff, async (req, res) => {
    const assignmentId = parseId(req.params.id);
    const studentId = String(req.params.studentId);
    const body = z
        .object({ grade: z.number().min(0).nullable(), feedback: z.string().trim().max(10_000).default('') })
        .parse(req.body);
    const grade = body.grade === null ? null : Math.round(body.grade * 100) / 100;

    const data = await db.transaction(async (tx) => {
        const assignment = await lockAssignment(tx, assignmentId, req.user!);
        if (assignment.status !== 'published') throw new HttpError(409, 'Publish the assignment before grading it.');
        if (grade !== null && grade > assignment.points) {
            throw new HttpError(400, `grade: This assignment is worth ${assignment.points} points.`);
        }
        const enrolled = and(eq(enrollments.classId, assignment.classId), eq(enrollments.studentId, studentId));
        if (!(await tx.$count(enrollments, enrolled))) throw new HttpError(404, "That student isn't in this class.");

        const before = await lockSubmission(tx, assignmentId, studentId);
        await tx.update(submissions).set({ grade, feedback: body.feedback }).where(eq(submissions.id, before.id));

        if (grade !== null) await removeNotifications(tx, ['assignment_due'], [assignmentId], studentId);
        if (grade === null) await removeNotifications(tx, ['assignment_grade'], [assignmentId], studentId);
        else if (grade !== before.grade || body.feedback !== before.feedback) {
            await notify(tx, [studentId], {
                kind: 'assignment_grade', refId: assignmentId, classId: assignment.classId, title: assignment.title,
            });
        }
        return { id: studentId, grade, feedback: body.feedback };
    });

    res.json({ data });
});

export default router;
