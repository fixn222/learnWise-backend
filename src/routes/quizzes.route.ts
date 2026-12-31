import express from 'express';
import { randomInt } from 'node:crypto';
import { and, asc, count, eq, max, sum } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import {
    attemptAnswers, enrollments, lessons, questions, quizAttempts, quizzes, user, workStatusEnum,
    type Question, type Quiz, type QuizAttempt,
} from '../db/schema';
import type { CurrentUser, Tx } from '../lib/class-access';
import { HttpError, orderSchema, parseId, requireSameItems } from '../lib/http';
import { cleanLessonHtml } from '../lib/lesson-content';
import { lockModule } from '../lib/lessons';
import { removeNotifications, workChanged } from '../lib/notifications';
import { recordCompletion } from '../lib/progress';
import {
    attemptScores, awardedPoints, findAttempt, findQuiz, hasAttempts, isFinished, isPassed,
    lockAttempt, lockQuiz, requireNoAttempts, retryAt, saveAnswers,
} from '../lib/quizzes';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin');
const student = requireRole('student');

const MAX_QUESTIONS = 100;

const title = z.string().trim().min(2).max(255);
const quizSchema = z
    .object({
        title,
        instructions: z.string().max(200_000).transform(cleanLessonHtml),
        timeLimitMinutes: z.number().int().min(1).max(600).nullable(),
        passMark: z.number().int().min(1).max(100),
        retryWaitMinutes: z.number().int().min(0).max(10_080),
        shuffle: z.boolean(),
        status: z.enum(workStatusEnum.enumValues),
    })
    .partial();

const questionBase = z.object({
    prompt: z.string().trim().min(1).max(5000),
    points: z.number().int().min(1).max(100),
});

/** Turns each type of question into the same set of columns. */
const questionSchema = z.discriminatedUnion('type', [
    questionBase
        .extend({
            type: z.literal('multiple_choice'),
            options: z.array(z.string().trim().min(1).max(500)).min(2).max(10),
            correctOption: z.number().int().min(0),
        })
        .refine((q) => new Set(q.options).size === q.options.length, { path: ['options'], message: 'Two options are the same' })
        .refine((q) => q.correctOption < q.options.length, { path: ['correctOption'], message: 'Choose the correct option' }),
    questionBase
        .extend({ type: z.literal('true_false'), correctOption: z.number().int().min(0).max(1) })
        .transform((q) => ({ ...q, options: ['True', 'False'] })),
]);

const answersSchema = z.object({
    answers: z
        .array(z.object({
            questionId: z.number().int().positive(),
            choice: z.number().int().min(0).nullish(),
        }))
        .max(MAX_QUESTIONS)
        .default([]),
});

const questionColumns = {
    id: questions.id,
    type: questions.type,
    prompt: questions.prompt,
    points: questions.points,
    options: questions.options,
    correctOption: questions.correctOption,
};

// ---- Quizzes ----

const DEFAULT_RETRY_WAIT_MINUTES = 10;

// A quiz inside a module, which learners have to pass to finish the course.
router.post('/modules/:id/quizzes', staff, async (req, res) => {
    const moduleId = parseId(req.params.id);
    const body = z.object({ title }).parse(req.body);

    const data = await db.transaction(async (tx) => {
        const { classId } = await lockModule(tx, moduleId, req.user!);
        const [row] = await tx
            .insert(quizzes)
            .values({ ...body, classId, moduleId, retryWaitMinutes: DEFAULT_RETRY_WAIT_MINUTES })
            .returning();
        return row;
    });

    res.status(201).json({ data });
});

// Admins get the questions with their answers. Learners get their own attempts instead.
router.get('/quizzes/:id', async (req, res) => {
    const currentUser = req.user!;
    const { quiz, className } = await findQuiz(parseId(req.params.id), currentUser);
    const common = { ...quiz, class: { id: quiz.classId, name: className } };

    if (currentUser.role !== 'student') {
        const [rows, attemptCount] = await Promise.all([
            db.select(questionColumns).from(questions).where(eq(questions.quizId, quiz.id))
                .orderBy(asc(questions.position), asc(questions.id)),
            db.$count(quizAttempts, eq(quizAttempts.quizId, quiz.id)),
        ]);
        res.json({ data: { ...common, questions: rows, attemptCount } });
        return;
    }

    const [[totals], attempts] = await Promise.all([
        db.select({ questionCount: count(), points: sum(questions.points).mapWith(Number) })
            .from(questions).where(eq(questions.quizId, quiz.id)),
        attemptScores(and(eq(quizAttempts.quizId, quiz.id), eq(quizAttempts.studentId, currentUser.id)))
            .orderBy(asc(quizAttempts.number)),
    ]);
    const current = attempts.find((attempt) => !isFinished(attempt));
    const finished = attempts.filter(isFinished);
    const waitUntil = retryAt(quiz, finished);

    res.json({
        data: {
            ...common,
            ...totals,
            currentAttemptId: current?.id ?? null,
            retryAt: waitUntil,
            canStart: !current && !waitUntil,
            passed: finished.some((attempt) => isPassed(attempt, quiz)),
            attempts: finished.map(({ studentId, quizId, deadline, ...attempt }) => ({
                ...attempt, submittedAt: attempt.submittedAt ?? deadline, passed: isPassed(attempt, quiz),
            })),
        },
    });
});

router.patch('/quizzes/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = quizSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        const before = await lockQuiz(tx, id, req.user!);
        if (body.status === 'published' && !(await tx.$count(questions, eq(questions.quizId, id)))) {
            throw new HttpError(409, 'Add a question before publishing this quiz.');
        }
        const [row] = await tx.update(quizzes).set(body).where(eq(quizzes.id, id)).returning();
        await workChanged(tx, 'quiz', before.classId, before, row!);
        return row;
    });

    res.json({ data });
});

router.delete('/quizzes/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const data = await db.transaction(async (tx) => {
        const quiz = await lockQuiz(tx, id, req.user!);
        await removeNotifications(tx, ['quiz'], [id]);
        await tx.delete(quizzes).where(eq(quizzes.id, id));
        return quiz;
    });
    res.json({ data });
});

// ---- Questions ----

const addToQuiz = async (tx: Tx, quizId: number, row: Omit<typeof questions.$inferInsert, 'quizId'>) => {
    await requireNoAttempts(tx, quizId);
    const [current] = await tx
        .select({ total: count(), last: max(questions.position) })
        .from(questions)
        .where(eq(questions.quizId, quizId));
    if (current!.total >= MAX_QUESTIONS) {
        throw new HttpError(409, `A quiz can have up to ${MAX_QUESTIONS} questions.`);
    }
    return tx
        .insert(questions)
        .values({ ...row, quizId, position: (current!.last ?? 0) + 1 })
        .returning(questionColumns);
};

router.post('/quizzes/:id/questions', staff, async (req, res) => {
    const quizId = parseId(req.params.id);
    const body = questionSchema.parse(req.body);
    const [data] = await db.transaction(async (tx) => {
        await lockQuiz(tx, quizId, req.user!);
        return addToQuiz(tx, quizId, body);
    });
    res.status(201).json({ data });
});

router.put('/quizzes/:id/questions/order', staff, async (req, res) => {
    const quizId = parseId(req.params.id);
    const { ids } = orderSchema.parse(req.body);
    await db.transaction(async (tx) => {
        await lockQuiz(tx, quizId, req.user!);
        requireSameItems(await tx.select({ id: questions.id }).from(questions).where(eq(questions.quizId, quizId)), ids);
        for (const [index, id] of ids.entries()) {
            await tx.update(questions).set({ position: index + 1 }).where(eq(questions.id, id));
        }
    });
    res.json({ data: { ids } });
});

const lockQuestion = async (tx: Tx, id: number, currentUser: CurrentUser): Promise<{ question: Question; quiz: Quiz }> => {
    const [question] = await tx.select().from(questions).where(eq(questions.id, id));
    if (!question) throw new HttpError(404, 'Question not found.');
    return { question, quiz: await lockQuiz(tx, question.quizId, currentUser) };
};

// Takes the whole question. Scores follow the new version, even for finished attempts.
router.patch('/questions/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = questionSchema.parse(req.body);
    const data = await db.transaction(async (tx) => {
        const { question, quiz } = await lockQuestion(tx, id, req.user!);
        // Saved answers refer to options by position.
        const reshaped = body.type !== question.type || body.options.length !== question.options.length;
        if (reshaped && (await hasAttempts(tx, quiz.id))) {
            throw new HttpError(409, "Learners have started this quiz, so the question type and number of options can't change.");
        }
        const [row] = await tx.update(questions).set(body).where(eq(questions.id, id)).returning(questionColumns);
        return row;
    });
    res.json({ data });
});

router.delete('/questions/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    await db.transaction(async (tx) => {
        const { quiz } = await lockQuestion(tx, id, req.user!);
        await requireNoAttempts(tx, quiz.id);
        if (quiz.status === 'published' && (await tx.$count(questions, eq(questions.quizId, quiz.id))) === 1) {
            throw new HttpError(409, 'A published quiz needs at least one question.');
        }
        await tx.delete(questions).where(eq(questions.id, id));
    });
    res.json({ data: { id } });
});

// ---- Attempts ----

const shuffled = (ids: number[]) => {
    const result = [...ids];
    for (let i = result.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [result[i], result[j]] = [result[j]!, result[i]!];
    }
    return result;
};

// Starts an attempt, or returns the one already in progress.
router.post('/quizzes/:id/attempts', student, async (req, res) => {
    const quizId = parseId(req.params.id);
    const studentId = req.user!.id;

    const data = await db.transaction(async (tx) => {
        const quiz = await lockQuiz(tx, quizId, req.user!);
        const previous = await tx
            .select()
            .from(quizAttempts)
            .where(and(eq(quizAttempts.quizId, quizId), eq(quizAttempts.studentId, studentId)));
        const current = previous.find((attempt) => !isFinished(attempt));
        if (current) return { id: current.id };

        const waitUntil = retryAt(quiz, previous);
        if (waitUntil) {
            const minutes = Math.ceil((waitUntil.getTime() - Date.now()) / 60_000);
            throw new HttpError(409, `You can try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
        }

        const rows = await tx
            .select({ id: questions.id })
            .from(questions)
            .where(eq(questions.quizId, quizId))
            .orderBy(asc(questions.position), asc(questions.id));
        const order = rows.map((row) => row.id);

        const startedAt = new Date();
        const deadline = quiz.timeLimitMinutes
            ? new Date(startedAt.getTime() + quiz.timeLimitMinutes * 60_000)
            : null;

        const [row] = await tx
            .insert(quizAttempts)
            .values({
                quizId,
                studentId,
                number: Math.max(0, ...previous.map((attempt) => attempt.number)) + 1,
                questionOrder: quiz.shuffle ? shuffled(order) : order,
                startedAt,
                deadline,
            })
            .returning({ id: quizAttempts.id });
        return row!;
    });

    res.status(201).json({ data });
});

const attemptQuestions = async (attempt: QuizAttempt) => {
    const rows = await db
        .select({
            ...questionColumns,
            choice: attemptAnswers.choice,
            awarded: awardedPoints,
        })
        .from(questions)
        .leftJoin(
            attemptAnswers,
            and(eq(attemptAnswers.questionId, questions.id), eq(attemptAnswers.attemptId, attempt.id))
        )
        .where(eq(questions.quizId, attempt.quizId));
    const position = new Map(attempt.questionOrder.map((id, index) => [id, index]));
    return rows.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
};

router.get('/attempts/:id', async (req, res) => {
    const currentUser = req.user!;
    const { attempt, quiz } = await findAttempt(parseId(req.params.id), currentUser);
    const isStudent = currentUser.role === 'student';
    const finished = isFinished(attempt);
    const rows = await attemptQuestions(attempt);

    const common = {
        id: attempt.id,
        number: attempt.number,
        startedAt: attempt.startedAt,
        finished,
        quiz: { id: quiz.id, title: quiz.title, instructions: quiz.instructions, classId: quiz.classId },
    };

    if (!finished) {
        if (!isStudent) throw new HttpError(409, 'This attempt is still in progress.');
        res.json({
            data: {
                ...common,
                // Counted here, so a wrong clock on the student's computer doesn't matter.
                secondsLeft: attempt.deadline
                    ? Math.max(0, Math.ceil((attempt.deadline.getTime() - Date.now()) / 1000))
                    : null,
                // Names what may be shown, so the correct answers can't slip through.
                questions: rows.map(({ id, type, prompt, points, options, choice }) => ({
                    id, type, prompt, points, options, choice,
                })),
            },
        });
        return;
    }

    const [scores, [person], moduleLessons] = await Promise.all([
        attemptScores(and(eq(quizAttempts.quizId, quiz.id), eq(quizAttempts.studentId, attempt.studentId))),
        db.select({ id: user.id, name: user.name }).from(user).where(eq(user.id, attempt.studentId)),
        db
            .select({ id: lessons.id, title: lessons.title })
            .from(lessons)
            .where(and(eq(lessons.moduleId, quiz.moduleId), eq(lessons.status, 'published')))
            .orderBy(asc(lessons.position), asc(lessons.id)),
    ]);
    const score = scores.find((row) => row.id === attempt.id);
    if (!score) throw new HttpError(404, 'Attempt not found.');
    const passed = isPassed(score, quiz);
    const showAnswers = !isStudent || scores.some((row) => isFinished(row) && isPassed(row, quiz));
    // Until they pass, learners see which answers were wrong, but not what the right ones are.
    const marked = rows.map((row) => ({ ...row, correctOption: null }));

    res.json({
        data: {
            ...common,
            submittedAt: attempt.submittedAt ?? attempt.deadline,
            score: score.score,
            points: score.points,
            passed,
            passMark: quiz.passMark,
            student: person,
            showAnswers,
            questions: showAnswers ? rows : marked,
            lessonsToReview: passed ? [] : moduleLessons,
        },
    });
});

router.patch('/attempts/:id/answers', student, async (req, res) => {
    const { attempt } = await findAttempt(parseId(req.params.id), req.user!);
    const { answers } = answersSchema.parse(req.body);
    await db.transaction(async (tx) => {
        const locked = await lockAttempt(tx, attempt.id);
        if (isFinished(locked)) throw new HttpError(409, 'This attempt is finished.');
        await saveAnswers(tx, locked, answers);
    });
    res.json({ data: { id: attempt.id } });
});

// Safe to send twice. Answers that arrive after the time is up are ignored.
router.post('/attempts/:id/submit', student, async (req, res) => {
    const { attempt, quiz } = await findAttempt(parseId(req.params.id), req.user!);
    const { answers } = answersSchema.parse(req.body ?? {});
    await db.transaction(async (tx) => {
        const locked = await lockAttempt(tx, attempt.id);
        if (isFinished(locked)) return;
        await saveAnswers(tx, locked, answers);
        await tx.update(quizAttempts).set({ submittedAt: new Date() }).where(eq(quizAttempts.id, attempt.id));
    });
    await recordCompletion(quiz.classId, req.user!.id);
    res.json({ data: { id: attempt.id } });
});

router.get('/quizzes/:id/attempts', staff, async (req, res) => {
    const { quiz } = await findQuiz(parseId(req.params.id), req.user!);
    const [scores, people] = await Promise.all([
        attemptScores(eq(quizAttempts.quizId, quiz.id)),
        db
            .select({ id: user.id, name: user.name, email: user.email })
            .from(enrollments)
            .innerJoin(user, eq(enrollments.studentId, user.id))
            .where(eq(enrollments.classId, quiz.classId))
            .orderBy(asc(user.name), asc(user.id)),
    ]);

    const data = people.flatMap((person) =>
        scores
            .filter((attempt) => attempt.studentId === person.id)
            .sort((a, b) => a.number - b.number)
            .map(({ studentId, quizId, deadline, ...attempt }) => ({
                ...attempt,
                finished: isFinished({ ...attempt, deadline }),
                submittedAt: attempt.submittedAt ?? deadline,
                student: person,
            }))
    );
    res.json({ data });
});

// Lets a learner start again without waiting, for example after a computer problem.
router.delete('/attempts/:id', staff, async (req, res) => {
    const { attempt } = await findAttempt(parseId(req.params.id), req.user!);
    await db.delete(quizAttempts).where(eq(quizAttempts.id, attempt.id));
    res.json({ data: { id: attempt.id } });
});

export default router;
