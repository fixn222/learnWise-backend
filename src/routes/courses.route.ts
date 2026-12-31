import express from 'express';
import { and, asc, count, desc, eq, exists, ilike, isNotNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { classes, courseLevelEnum, departments, enrollments, lessons, modules, quizzes, subjects } from '../db/schema';
import { lockStudent, type CurrentUser } from '../lib/class-access';
import { contains, HttpError, paginate, paginationSchema, parseId, searchSchema } from '../lib/http';
import { completedLessonCount, publishedLessonCount } from '../lib/lessons';
import { completedAt, passedQuizCount, requiredQuizCount } from '../lib/progress';
import { requireRole } from '../middleware/auth';

// The public side of classes: anyone can look, so req.user may be missing here.
const router = express.Router();

/** Courses an admin has published. Everything else looks like it doesn't exist. */
const isPublic = and(isNotNull(classes.publishedAt), eq(classes.status, 'active'));

const listQuery = paginationSchema.extend({
    search: searchSchema,
    categoryId: z.coerce.number().int().positive().max(2_147_483_647).optional(),
    level: z.enum(courseLevelEnum.enumValues).optional(),
});

const isEnrolled = (userId: string) =>
    exists(
        db
            .select({ one: sql`1` })
            .from(enrollments)
            .where(and(eq(enrollments.classId, classes.id), eq(enrollments.studentId, userId)))
    );

// Named one by one, so private things such as the invite code can't slip through.
const selectCourses = (currentUser: CurrentUser | undefined) =>
    db
        .select({
            id: classes.id,
            name: classes.name,
            description: classes.description,
            bannerUrl: classes.bannerUrl,
            level: classes.level,
            estimatedHours: classes.estimatedHours,
            category: { id: departments.id, name: departments.name },
            lessonCount: publishedLessonCount(classes.id),
            quizCount: requiredQuizCount(classes.id),
            learnerCount: db.$count(enrollments, eq(enrollments.classId, classes.id)),
            enrolled: currentUser ? sql<boolean>`${isEnrolled(currentUser.id)}` : sql<boolean>`false`,
            completedCount: currentUser ? completedLessonCount(classes.id, currentUser.id) : sql<number>`0`.mapWith(Number),
            passedQuizCount: currentUser ? passedQuizCount(classes.id, currentUser.id) : sql<number>`0`.mapWith(Number),
            completedAt: currentUser ? completedAt(classes.id, currentUser.id) : sql<null>`null`,
        })
        .from(classes)
        .innerJoin(subjects, eq(classes.subjectId, subjects.id))
        .innerJoin(departments, eq(subjects.departmentId, departments.id));

router.get('/', async (req, res) => {
    const { page, limit, search, categoryId, level } = listQuery.parse(req.query);
    const where = and(
        isPublic,
        categoryId ? eq(departments.id, categoryId) : undefined,
        level ? eq(classes.level, level) : undefined,
        search
            ? or(
                ilike(classes.name, contains(search)),
                ilike(classes.description, contains(search)),
                ilike(subjects.name, contains(search)),
                ilike(departments.name, contains(search))
            )
            : undefined
    );

    const [totals, data] = await Promise.all([
        db
            .select({ total: count() })
            .from(classes)
            .innerJoin(subjects, eq(classes.subjectId, subjects.id))
            .innerJoin(departments, eq(subjects.departmentId, departments.id))
            .where(where),
        selectCourses(req.user)
            .where(where)
            .orderBy(desc(classes.publishedAt), desc(classes.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

// Only categories that have something in them.
router.get('/categories', async (_req, res) => {
    const data = await db
        .select({ id: departments.id, name: departments.name, courseCount: count() })
        .from(classes)
        .innerJoin(subjects, eq(classes.subjectId, subjects.id))
        .innerJoin(departments, eq(subjects.departmentId, departments.id))
        .where(isPublic)
        .groupBy(departments.id)
        .orderBy(asc(departments.name));
    res.json({ data });
});

router.get('/:id', async (req, res) => {
    const id = parseId(req.params.id);
    const [[course], moduleRows, lessonRows, quizRows] = await Promise.all([
        selectCourses(req.user).where(and(eq(classes.id, id), isPublic)),
        db
            .select({ id: modules.id, title: modules.title })
            .from(modules)
            .where(eq(modules.classId, id))
            .orderBy(asc(modules.position), asc(modules.id)),
        // Titles only. Opening a lesson or quiz needs an account and enrolment.
        db
            .select({
                moduleId: lessons.moduleId, id: lessons.id, title: lessons.title,
                hasVideo: sql<boolean>`${lessons.videoUrl} is not null`,
            })
            .from(lessons)
            .innerJoin(modules, eq(lessons.moduleId, modules.id))
            .where(and(eq(modules.classId, id), eq(lessons.status, 'published')))
            .orderBy(asc(lessons.position), asc(lessons.id)),
        db
            .select({ moduleId: quizzes.moduleId, id: quizzes.id, title: quizzes.title })
            .from(quizzes)
            .innerJoin(modules, eq(quizzes.moduleId, modules.id))
            .where(and(eq(modules.classId, id), eq(quizzes.status, 'published')))
            .orderBy(asc(quizzes.id)),
    ]);
    if (!course) throw new HttpError(404, 'Course not found.');

    const outline = moduleRows
        .map((module) => ({
            ...module,
            lessons: lessonRows.filter((row) => row.moduleId === module.id).map(({ moduleId, ...lesson }) => lesson),
            quizzes: quizRows.filter((row) => row.moduleId === module.id).map(({ moduleId, ...quiz }) => quiz),
        }))
        .filter((module) => module.lessons.length > 0 || module.quizzes.length > 0);
    res.json({ data: { ...course, modules: outline } });
});

// Safe to send twice. There's no code and no limit on places; leaving is the same as for any class.
router.post('/:id/enrolment', requireRole('student'), async (req, res) => {
    const id = parseId(req.params.id);
    const studentId = req.user!.id;
    await db.transaction(async (tx) => {
        await lockStudent(tx, studentId);
        const [course] = await tx
            .select({ id: classes.id })
            .from(classes)
            .where(and(eq(classes.id, id), isPublic))
            .for('share');
        if (!course) throw new HttpError(404, 'Course not found.');
        await tx.insert(enrollments).values({ classId: id, studentId }).onConflictDoNothing();
    });
    res.status(201).json({ data: { id } });
});

export default router;
