import express, { type Request, type Response } from 'express';
import { and, asc, count, desc, eq, getTableColumns, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import {
    classes, classStatusEnum, courseLevelEnum, departments, enrollments, lessons, modules, subjects, user,
} from '../db/schema';
import { certificateCode } from '../lib/certificates';
import { lockClass, visibleTo, type CurrentUser, type Tx } from '../lib/class-access';
import { contains, HttpError, paginate, paginationSchema, parseId, searchSchema } from '../lib/http';
import { completedLessonCount, filesInClass, publishedLessonCount } from '../lib/lessons';
import { forgetClass } from '../lib/notifications';
import { completedAt, nextStep, passedQuizCount, requiredQuizCount } from '../lib/progress';
import { removeStoredFiles, storePublicImage } from '../lib/storage';
import { readFile, receiveFile } from '../lib/uploads';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin');

const idSchema = z.number().int().positive().max(2_147_483_647);

// No defaults here: updates use this too, where a missing field means "leave it alone".
const bodySchema = z.object({
    name: z.string().trim().min(2).max(50),
    description: z.string().trim().min(5).max(5000),
    subjectId: idSchema,
    teacherId: z.string().min(1).optional(),
    level: z.enum(courseLevelEnum.enumValues).optional(),
    estimatedHours: z.number().int().min(1).max(1000).nullish(),
    status: z.enum(classStatusEnum.enumValues).optional(),
    bannerUrl: z.url({ protocol: /^https$/ }).max(2000).nullish(),
});

const updateSchema = bodySchema.partial().extend({ published: z.boolean().optional() });

const listQuery = paginationSchema.extend({
    search: searchSchema,
    status: z.enum(classStatusEnum.enumValues).optional(),
});

const selectClasses = (currentUser: CurrentUser) => {
    return db
        .select({
            ...getTableColumns(classes),
            subject: { id: subjects.id, name: subjects.name, code: subjects.code },
            department: { id: departments.id, name: departments.name },
            teacher: { id: user.id, name: user.name, image: user.image },
            studentCount: db.$count(enrollments, eq(enrollments.classId, classes.id)),
            lessonCount: publishedLessonCount(classes.id),
            quizCount: requiredQuizCount(classes.id),
            ...(currentUser.role === 'student'
                ? {
                    completedCount: completedLessonCount(classes.id, currentUser.id),
                    passedQuizCount: passedQuizCount(classes.id, currentUser.id),
                    nextStep: nextStep(classes.id, currentUser.id),
                    completedAt: completedAt(classes.id, currentUser.id),
                    certificateCode: certificateCode(classes.id, currentUser.id),
                }
                : {}),
        })
        .from(classes)
        .innerJoin(subjects, eq(classes.subjectId, subjects.id))
        .innerJoin(departments, eq(subjects.departmentId, departments.id))
        .innerJoin(user, eq(classes.teacherId, user.id));
};

const requireSubject = async (tx: Tx, id: number) => {
    if (!(await tx.$count(subjects, eq(subjects.id, id)))) {
        throw new HttpError(400, 'subjectId: That subject does not exist.');
    }
};

/** The shared lock stops their role changing before the class is saved. */
const requireTeacher = async (tx: Tx, id: string) => {
    const [teacher] = await tx
        .select({ id: user.id })
        .from(user)
        .where(and(eq(user.id, id), eq(user.role, 'admin')))
        .for('share');
    if (!teacher) throw new HttpError(400, 'teacherId: Only an admin can run a course.');
};

router.get('/', async (req, res) => {
    const { page, limit, search, status } = listQuery.parse(req.query);
    const currentUser = req.user!;

    const where = and(
        visibleTo(currentUser),
        status ? eq(classes.status, status) : undefined,
        search
            ? or(
                ilike(classes.name, contains(search)),
                ilike(subjects.name, contains(search)),
                ilike(subjects.code, contains(search))
            )
            : undefined
    );

    const [totals, data] = await Promise.all([
        db
            .select({ total: count() })
            .from(classes)
            .innerJoin(subjects, eq(classes.subjectId, subjects.id))
            .where(where),
        selectClasses(currentUser)
            .where(where)
            .orderBy(desc(classes.createdAt), desc(classes.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);

    res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

// Uploaded before the class is saved, which then stores the returned address as bannerUrl.
router.post('/banner', staff, ...receiveFile(5 * 1024 * 1024), async (req: Request, res: Response) => {
    const { data, extension, mime } = readFile(req, ['.png', '.jpg', '.jpeg', '.webp']);
    res.status(201).json({ data: { url: await storePublicImage(data, extension, mime) } });
});

router.post('/', staff, async (req, res) => {
    const body = bodySchema.parse(req.body);
    const teacherId = body.teacherId ?? req.user!.id;

    const data = await db.transaction(async (tx) => {
        await requireSubject(tx, body.subjectId);
        await requireTeacher(tx, teacherId);

        const [row] = await tx.insert(classes).values({ ...body, teacherId }).returning({ id: classes.id });
        return row;
    });

    res.status(201).json({ data });
});

router.get('/:id', async (req, res) => {
    const currentUser = req.user!;
    const [data] = await selectClasses(currentUser).where(
        and(eq(classes.id, parseId(req.params.id)), visibleTo(currentUser))
    );
    if (!data) throw new HttpError(404, 'Class not found.');
    res.json({ data });
});

router.patch('/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const { teacherId, published, ...changes } = updateSchema.parse(req.body);
    const currentUser = req.user!;

    const data = await db.transaction(async (tx) => {
        // Users are locked before classes, as when someone enrols.
        if (teacherId) await requireTeacher(tx, teacherId);

        const before = await lockClass(tx, id, currentUser);
        if (changes.subjectId) await requireSubject(tx, changes.subjectId);

        if (published) {
            const [ready] = await tx
                .select({ id: lessons.id })
                .from(lessons)
                .innerJoin(modules, eq(lessons.moduleId, modules.id))
                .where(and(eq(modules.classId, id), eq(lessons.status, 'published')))
                .limit(1);
            if (!ready) throw new HttpError(409, 'Publish at least one lesson first.');
        }

        const [row] = await tx
            .update(classes)
            .set({
                ...changes,
                ...(teacherId ? { teacherId } : {}),
                // Publishing twice keeps the first date, so the course doesn't jump up the list.
                ...(published === undefined ? {} : { publishedAt: published ? before.publishedAt ?? new Date() : null }),
            })
            .where(eq(classes.id, id))
            .returning();
        if (row!.teacherId !== before.teacherId) await forgetClass(tx, id, before.teacherId);
        return row;
    });

    res.json({ data });
});

// Permanent, and removes enrollments. Archiving keeps them.
router.delete('/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);

    const { data, files } = await db.transaction(async (tx) => {
        const data = await lockClass(tx, id, req.user!);
        const files = await filesInClass(tx, id);
        await tx.delete(classes).where(eq(classes.id, id));
        return { data, files };
    });
    await removeStoredFiles(files);

    res.json({ data });
});

router.get('/:id/students', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const { page, limit, search } = paginationSchema.extend({ search: searchSchema }).parse(req.query);

    const [found] = await db.select({ id: classes.id }).from(classes).where(and(eq(classes.id, id), visibleTo(req.user!)));
    if (!found) throw new HttpError(404, 'Class not found.');

    const where = and(
        eq(enrollments.classId, id),
        search ? or(ilike(user.name, contains(search)), ilike(user.email, contains(search))) : undefined
    );

    const [totals, data] = await Promise.all([
        db.select({ total: count() }).from(enrollments).innerJoin(user, eq(enrollments.studentId, user.id)).where(where),
        db
            .select({
                id: user.id,
                name: user.name,
                email: user.email,
                image: user.image,
                completedCount: completedLessonCount(id, user.id),
                passedQuizCount: passedQuizCount(id, user.id),
                completedAt: completedAt(id, user.id),
            })
            .from(enrollments)
            .innerJoin(user, eq(enrollments.studentId, user.id))
            .where(where)
            .orderBy(asc(user.name), asc(user.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);

    res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

// Admins can remove anyone; learners can only leave themselves.
router.delete('/:id/students/:studentId', async (req, res) => {
    const id = parseId(req.params.id);
    const { studentId } = req.params;
    const currentUser = req.user!;

    if (currentUser.role === 'student' && studentId !== currentUser.id) {
        throw new HttpError(403, 'You can only leave a course yourself.');
    }

    await db.transaction(async (tx) => {
        await lockClass(tx, id, currentUser);
        const removed = await tx
            .delete(enrollments)
            .where(and(eq(enrollments.classId, id), eq(enrollments.studentId, studentId)))
            .returning();
        if (removed.length === 0) throw new HttpError(404, "That learner isn't in this course.");
        await forgetClass(tx, id, studentId);
    });

    res.json({ data: { id: studentId } });
});

export default router;
