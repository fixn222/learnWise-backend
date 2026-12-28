import express from 'express';
import { and, asc, eq, gte, lt } from 'drizzle-orm';
import { db } from '../db';
import { assignments, classes, quizzes } from '../db/schema';
import { visibleTo } from '../lib/class-access';
import { HttpError } from '../lib/http';

const router = express.Router();

const DAY = 24 * 60 * 60 * 1000;

router.get('/calendar/:month', async (req, res) => {
    const currentUser = req.user!;
    const { month } = req.params;
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(404, 'Use a month such as 2026-12.');
    const [year, number] = month.split('-').map(Number) as [number, number];

    // A month view also shows days of the months around it, in the reader's own time zone.
    const from = new Date(Date.UTC(year, number - 1, 1) - 8 * DAY);
    const to = new Date(Date.UTC(year, number, 1) + 8 * DAY);
    const mine = and(eq(classes.status, 'active'), visibleTo(currentUser));
    const isStudent = currentUser.role === 'student';

    const [classRows, assignmentRows, quizRows] = await Promise.all([
        db
            .select({ id: classes.id, name: classes.name, schedules: classes.schedules })
            .from(classes)
            .where(mine)
            .orderBy(asc(classes.name), asc(classes.id)),
        db
            .select({ id: assignments.id, title: assignments.title, status: assignments.status, dueAt: assignments.dueAt, classId: classes.id })
            .from(assignments)
            .innerJoin(classes, eq(assignments.classId, classes.id))
            .where(and(
                mine, gte(assignments.dueAt, from), lt(assignments.dueAt, to),
                isStudent ? eq(assignments.status, 'published') : undefined
            )),
        db
            .select({ id: quizzes.id, title: quizzes.title, status: quizzes.status, dueAt: quizzes.closesAt, classId: classes.id })
            .from(quizzes)
            .innerJoin(classes, eq(quizzes.classId, classes.id))
            .where(and(
                mine, gte(quizzes.closesAt, from), lt(quizzes.closesAt, to),
                isStudent ? eq(quizzes.status, 'published') : undefined
            )),
    ]);

    const deadlines = [
        ...assignmentRows.map((row) => ({ ...row, kind: 'assignment' as const })),
        ...quizRows.map((row) => ({ ...row, kind: 'quiz' as const })),
    ]
        .map(({ status, ...row }) => ({ ...row, draft: status === 'draft' }))
        .sort((a, b) => a.dueAt!.getTime() - b.dueAt!.getTime() || a.id - b.id);

    res.json({ data: { id: month, classes: classRows, deadlines } });
});

export default router;
