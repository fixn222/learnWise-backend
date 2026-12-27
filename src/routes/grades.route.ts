import express from 'express';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { assignments, classes, quizzes } from '../db/schema';
import { visibleTo, type CurrentUser } from '../lib/class-access';
import { byDueDate, classGrades } from '../lib/grades';
import { HttpError, parseId } from '../lib/http';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin', 'teacher');

const requireClass = async (id: number, currentUser: CurrentUser) => {
    const [found] = await db
        .select({ id: classes.id, name: classes.name })
        .from(classes)
        .where(and(eq(classes.id, id), visibleTo(currentUser)));
    if (!found) throw new HttpError(404, 'Class not found.');
    return found;
};

// Assignments and quizzes for the class page. Staff also see drafts, and how much needs marking.
router.get('/classes/:id/coursework', async (req, res) => {
    const currentUser = req.user!;
    const { id } = await requireClass(parseId(req.params.id), currentUser);
    const isStudent = currentUser.role === 'student';
    const { work, students } = await classGrades(id, isStudent ? currentUser.id : undefined);

    if (isStudent) {
        const grades = students[0]?.grades ?? {};
        res.json({ data: { id, work: work.map((item) => ({ ...item, ...grades[item.key] })) } });
        return;
    }

    const draft = { points: null, draft: true, handedIn: 0, toMark: 0 };
    const [draftAssignments, draftQuizzes] = await Promise.all([
        db
            .select({ id: assignments.id, title: assignments.title, dueAt: assignments.dueAt })
            .from(assignments)
            .where(and(eq(assignments.classId, id), eq(assignments.status, 'draft'))),
        db
            .select({ id: quizzes.id, title: quizzes.title, dueAt: quizzes.closesAt })
            .from(quizzes)
            .where(and(eq(quizzes.classId, id), eq(quizzes.status, 'draft'))),
    ]);
    const data = [
        ...work.map((item) => {
            const statuses = students.map((person) => person.grades[item.key]!.status);
            const toMark = statuses.filter((status) => status === 'submitted').length;
            return {
                ...item, draft: false, toMark, handedIn: toMark + statuses.filter((status) => status === 'graded').length,
            };
        }),
        ...draftAssignments.map((item) => ({ ...item, ...draft, key: `assignment-${item.id}`, kind: 'assignment' })),
        ...draftQuizzes.map((item) => ({ ...item, ...draft, key: `quiz-${item.id}`, kind: 'quiz' })),
    ].sort(byDueDate);
    res.json({ data: { id, work: data } });
});

// Staff get the whole class. Students only ever get themselves.
router.get('/classes/:id/grades', async (req, res) => {
    const currentUser = req.user!;
    const { id } = await requireClass(parseId(req.params.id), currentUser);
    const grades = await classGrades(id, currentUser.role === 'student' ? currentUser.id : undefined);
    res.json({ data: { id, ...grades } });
});

const csvCell = (value: string | number | null) => {
    if (value === null) return '';
    if (typeof value === 'number') return String(value);
    // Excel runs text that starts like a formula, and students choose their own names.
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return `"${safe.replace(/"/g, '""')}"`;
};

router.get('/classes/:id/grades.csv', staff, async (req, res) => {
    const found = await requireClass(parseId(req.params.id), req.user!);
    const { work, students } = await classGrades(found.id);
    const rows = [
        ['Name', 'Email', ...work.map((item) => `${item.title} (out of ${item.points})`), 'Average %'],
        ...students.map((person) => [
            person.name, person.email, ...work.map((item) => person.grades[item.key]!.score), person.average,
        ]),
    ];
    res.attachment(`${found.name} grades.csv`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    // The first character tells Excel the file is UTF-8, so accents survive.
    res.send(`\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`);
});

export default router;
