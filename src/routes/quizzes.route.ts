import express from 'express';
import { randomInt } from 'node:crypto';
import { and, asc, count, desc, eq, exists, ilike, inArray, max, sql, sum } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import {
    attemptAnswers, enrollments, lessons, questions, questionTypeEnum, quizAttempts, quizzes, user, workStatusEnum,
    type Question, type Quiz, type QuizAttempt,
} from '../db/schema';
import { lockClass, type CurrentUser, type Tx } from '../lib/class-access';
import {
    contains, HttpError, orderSchema, paginate, paginationSchema, parseId, requireSameItems, searchSchema,
} from '../lib/http';
import { cleanLessonHtml } from '../lib/lesson-content';
import { lockModule } from '../lib/lessons';
import { notify, removeNotifications, workChanged } from '../lib/notifications';
import { recordCompletion } from '../lib/progress';
import {
    attemptScores, awardedPoints, findAttempt, findQuiz, hasAttempts, isClosed, isFinished, isPassed,
    lockAttempt, lockQuiz, mayShowAnswers, needsMarking, requireNoAttempts, retryAt, saveAnswers,
} from '../lib/quizzes';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin', 'teacher');
const student = requireRole('student');

const MAX_QUESTIONS = 100;

const title = z.string().trim().min(2).max(255);
const quizSchema = z
    .object({
        title,
        instructions: z.string().max(200_000).transform(cleanLessonHtml),
        timeLimitMinutes: z.number().int().min(1).max(600).nullable(),
        maxAttempts: z.number().int().min(1).max(100).nullable(),
        closesAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).nullable(),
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
        .refine((q) => q.correctOption < q.options.length, { path: ['correctOption'], message: 'Choose the correct option' })
        .transform((q) => ({ ...q, sampleAnswer: null })),
    questionBase
        .extend({ type: z.literal('true_false'), correctOption: z.number().int().min(0).max(1) })
        .transform((q) => ({ ...q, options: ['True', 'False'], sampleAnswer: null })),
    questionBase
        .extend({ type: z.literal('short_answer'), sampleAnswer: z.string().trim().max(5000).nullish() })
        .transform((q) => ({ ...q, options: [] as string[], correctOption: null, sampleAnswer: q.sampleAnswer || null })),
]);

const answersSchema = z.object({
    answers: z
        .array(z.object({
            questionId: z.number().int().positive(),
            choice: z.number().int().min(0).nullish(),
            text: z.string().max(10_000).optional(),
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
    sampleAnswer: questions.sampleAnswer,
};

// ---- Quizzes ----

router.post('/classes/:id/quizzes', staff, async (req, res) => {
    const classId = parseId(req.params.id);
    const body = z.object({ title }).parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockClass(tx, classId, req.user!);
        const [row] = await tx.insert(quizzes).values({ ...body, classId }).returning();
        return row;
    });

    res.status(201).json({ data });
});

const DEFAULT_RETRY_WAIT_MINUTES = 10;

// A quiz inside a module, which learners have to pass to finish the course.
router.post('/modules/:id/quizzes', staff, async (req, res) => {
    const moduleId = parseId(req.params.id);
    const body = z.object({ title }).parse(req.body);

    const data = await db.transaction(async (tx) => {
        const { classId } = await lockModule(tx, moduleId, req.user!);
        const [row] = await tx
            .insert(quizzes)
            .values({ ...body, classId, moduleId, maxAttempts: null, retryWaitMinutes: DEFAULT_RETRY_WAIT_MINUTES })
            .returning();
        return row;
    });

    res.status(201).json({ data });
});

// Staff get the questions with their answers. Students get their own attempts instead.
router.get('/quizzes/:id', async (req, res) => {
    const currentUser = req.user!;
    const { quiz, className } = await findQuiz(parseId(req.params.id), currentUser);
    const common = { ...quiz, class: { id: quiz.classId, name: className }, closed: isClosed(quiz) };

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
    const attemptsLeft = quiz.maxAttempts === null || attempts.length < quiz.maxAttempts;

    res.json({
        data: {
            ...common,
            ...totals,
            currentAttemptId: current?.id ?? null,
            attemptsLeft,
            retryAt: waitUntil,
            canStart: !current && !isClosed(quiz) && attemptsLeft && !waitUntil,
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
        // Otherwise someone could get stuck, and never be able to finish the course.
        if (before.moduleId !== null && (body.maxAttempts || body.closesAt)) {
            throw new HttpError(409, "A quiz in a module can't close or limit attempts, because learners must pass it.");
        }
        if (body.status === 'published' && !(await tx.$count(questions, eq(questions.quizId, id)))) {
            throw new HttpError(409, 'Add a question before publishing this quiz.');
        }
        const [row] = await tx.update(quizzes).set(body).where(eq(quizzes.id, id)).returning();
        await workChanged(
            tx, 'quiz', before.classId,
            { ...before, dueAt: before.closesAt },
            { ...row!, dueAt: row!.closesAt }
        );
        return row;
    });

    res.json({ data });
});

router.delete('/quizzes/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const data = await db.transaction(async (tx) => {
        const quiz = await lockQuiz(tx, id, req.user!);
        await removeNotifications(tx, ['quiz', 'quiz_due', 'quiz_grade'], [id]);
        await tx.delete(quizzes).where(eq(quizzes.id, id));
        return quiz;
    });
    res.json({ data });
});

// ---- Questions ----

/** Nobody marks short answers in open courses, so a quiz with one could never be passed. */
const requireAutomaticMarking = (quiz: Quiz, rows: Pick<Question, 'type'>[]) => {
    if (quiz.moduleId !== null && rows.some((row) => row.type === 'short_answer')) {
        throw new HttpError(409, "A quiz in a module can't have short answers, because it's marked automatically.");
    }
};

const addToQuiz = async (tx: Tx, quiz: Quiz, rows: Omit<typeof questions.$inferInsert, 'quizId' | 'ownerId'>[]) => {
    const quizId = quiz.id;
    requireAutomaticMarking(quiz, rows);
    await requireNoAttempts(tx, quizId);
    const [current] = await tx
        .select({ total: count(), last: max(questions.position) })
        .from(questions)
        .where(eq(questions.quizId, quizId));
    if (current!.total + rows.length > MAX_QUESTIONS) {
        throw new HttpError(409, `A quiz can have up to ${MAX_QUESTIONS} questions.`);
    }
    return tx
        .insert(questions)
        .values(rows.map((row, index) => ({ ...row, quizId, position: (current!.last ?? 0) + index + 1 })))
        .returning(questionColumns);
};

router.post('/quizzes/:id/questions', staff, async (req, res) => {
    const quizId = parseId(req.params.id);
    const body = questionSchema.parse(req.body);
    const [data] = await db.transaction(async (tx) => {
        return addToQuiz(tx, await lockQuiz(tx, quizId, req.user!), [body]);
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

// Copies questions from the teacher's own bank into the quiz.
router.post('/quizzes/:id/questions/from-bank', staff, async (req, res) => {
    const quizId = parseId(req.params.id);
    const { ids } = z.object({ ids: z.array(z.number().int().positive()).min(1).max(MAX_QUESTIONS) }).parse(req.body);
    const data = await db.transaction(async (tx) => {
        const quiz = await lockQuiz(tx, quizId, req.user!);
        const rows = await tx
            .select(questionColumns)
            .from(questions)
            .where(and(eq(questions.ownerId, req.user!.id), inArray(questions.id, ids)));
        if (rows.length !== new Set(ids).size) throw new HttpError(404, 'Question not found.');
        const byId = new Map(rows.map(({ id, ...row }) => [id, row]));
        return addToQuiz(tx, quiz, [...new Set(ids)].map((id) => byId.get(id)!));
    });
    res.status(201).json({ data: { added: data.length } });
});

// The teacher's own question bank.
router.get('/questions', staff, async (req, res) => {
    const { page, limit, search, type } = paginationSchema
        .extend({ search: searchSchema, type: z.enum(questionTypeEnum.enumValues).optional() })
        .parse(req.query);
    const where = and(
        eq(questions.ownerId, req.user!.id),
        type ? eq(questions.type, type) : undefined,
        search ? ilike(questions.prompt, contains(search)) : undefined
    );
    const [total, data] = await Promise.all([
        db.$count(questions, where),
        db.select(questionColumns).from(questions).where(where).orderBy(desc(questions.id))
            .limit(limit).offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, total) });
});

router.post('/questions', staff, async (req, res) => {
    const body = questionSchema.parse(req.body);
    const [data] = await db.insert(questions).values({ ...body, ownerId: req.user!.id }).returning(questionColumns);
    res.status(201).json({ data });
});

/** Locks a question in the user's own bank, or in a quiz they manage. */
const lockQuestion = async (tx: Tx, id: number, currentUser: CurrentUser): Promise<{ question: Question; quiz?: Quiz }> => {
    const [question] = await tx.select().from(questions).where(eq(questions.id, id));
    if (question?.ownerId === currentUser.id) return { question };
    if (!question?.quizId) throw new HttpError(404, 'Question not found.');
    return { question, quiz: await lockQuiz(tx, question.quizId, currentUser) };
};

router.post('/questions/:id/copy-to-bank', staff, async (req, res) => {
    const data = await db.transaction(async (tx) => {
        const { question } = await lockQuestion(tx, parseId(req.params.id), req.user!);
        const { type, prompt, points, options, correctOption, sampleAnswer } = question;
        const [row] = await tx
            .insert(questions)
            .values({ type, prompt, points, options, correctOption, sampleAnswer, ownerId: req.user!.id })
            .returning(questionColumns);
        return row;
    });
    res.status(201).json({ data });
});

// Takes the whole question. Scores follow the new version, even for finished attempts.
router.patch('/questions/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = questionSchema.parse(req.body);
    const data = await db.transaction(async (tx) => {
        const { question, quiz } = await lockQuestion(tx, id, req.user!);
        if (quiz) requireAutomaticMarking(quiz, [body]);
        // Saved answers refer to options by position.
        const reshaped = body.type !== question.type || body.options.length !== question.options.length;
        if (quiz && reshaped && (await hasAttempts(tx, quiz.id))) {
            throw new HttpError(409, "Students have started this quiz, so the question type and number of options can't change.");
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
        if (quiz) {
            await requireNoAttempts(tx, quiz.id);
            if (quiz.status === 'published' && (await tx.$count(questions, eq(questions.quizId, quiz.id))) === 1) {
                throw new HttpError(409, 'A published quiz needs at least one question.');
            }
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

        if (isClosed(quiz)) throw new HttpError(409, 'This quiz is closed.');
        if (quiz.maxAttempts !== null && previous.length >= quiz.maxAttempts) {
            throw new HttpError(409, 'You have no attempts left.');
        }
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
        const ends = [
            quiz.timeLimitMinutes ? startedAt.getTime() + quiz.timeLimitMinutes * 60_000 : Infinity,
            quiz.closesAt?.getTime() ?? Infinity,
        ];
        const deadline = Math.min(...ends);

        const [row] = await tx
            .insert(quizAttempts)
            .values({
                quizId,
                studentId,
                number: Math.max(0, ...previous.map((attempt) => attempt.number)) + 1,
                questionOrder: quiz.shuffle ? shuffled(order) : order,
                startedAt,
                deadline: deadline === Infinity ? null : new Date(deadline),
            })
            .returning({ id: quizAttempts.id });
        await removeNotifications(tx, ['quiz_due'], [quizId], studentId);
        return row!;
    });

    res.status(201).json({ data });
});

const attemptQuestions = async (attempt: QuizAttempt) => {
    const rows = await db
        .select({
            ...questionColumns,
            choice: attemptAnswers.choice,
            text: attemptAnswers.text,
            awarded: awardedPoints,
            needsMarking,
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
                questions: rows.map(({ id, type, prompt, points, options, choice, text }) => ({
                    id, type, prompt, points, options, choice, text,
                })),
            },
        });
        return;
    }

    const [scores, [person], moduleLessons] = await Promise.all([
        attemptScores(and(eq(quizAttempts.quizId, quiz.id), eq(quizAttempts.studentId, attempt.studentId))),
        db.select({ id: user.id, name: user.name }).from(user).where(eq(user.id, attempt.studentId)),
        quiz.moduleId === null
            ? []
            : db
                .select({ id: lessons.id, title: lessons.title })
                .from(lessons)
                .where(and(eq(lessons.moduleId, quiz.moduleId), eq(lessons.status, 'published')))
                .orderBy(asc(lessons.position), asc(lessons.id)),
    ]);
    const score = scores.find((row) => row.id === attempt.id);
    if (!score) throw new HttpError(404, 'Attempt not found.');
    const passed = isPassed(score, quiz);
    const inModule = quiz.moduleId !== null;
    const passedBefore = scores.some((row) => isFinished(row) && isPassed(row, quiz));
    const showAnswers = !isStudent || mayShowAnswers(quiz, scores.length) || (inModule && passedBefore);
    // Until they pass, learners see which answers were wrong, but not what the right ones are.
    const marked = rows.map((row) => ({ ...row, correctOption: null, sampleAnswer: null }));

    res.json({
        data: {
            ...common,
            submittedAt: attempt.submittedAt ?? attempt.deadline,
            score: score.score,
            points: score.points,
            toMark: score.toMark,
            passed,
            passMark: quiz.passMark,
            student: person,
            showAnswers,
            questions: showAnswers ? rows : inModule ? marked : [],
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

// The teacher's marks for short answers.
router.patch('/attempts/:id/marks', staff, async (req, res) => {
    const { attempt } = await findAttempt(parseId(req.params.id), req.user!);
    const { marks } = z
        .object({
            marks: z.array(z.object({ questionId: z.number().int().positive(), points: z.number().min(0) })).min(1).max(MAX_QUESTIONS),
        })
        .parse(req.body);

    await db.transaction(async (tx) => {
        const locked = await lockAttempt(tx, attempt.id);
        if (!isFinished(locked)) throw new HttpError(409, 'This attempt is still in progress.');
        const saved = await tx.select().from(attemptAnswers).where(eq(attemptAnswers.attemptId, locked.id));
        const oldPoints = new Map(saved.map((answer) => [answer.questionId, answer.points]));
        const [before] = await attemptScores(eq(quizAttempts.id, locked.id), tx);
        // The first time everything is marked is news, and so is a different mark after that.
        let isNews = before!.toMark > 0;
        for (const mark of marks) {
            const [question] = await tx
                .select()
                .from(questions)
                .where(and(eq(questions.id, mark.questionId), eq(questions.quizId, locked.quizId)));
            if (question?.type !== 'short_answer') throw new HttpError(400, 'Only short answers are marked by hand.');
            if (mark.points > question.points) {
                throw new HttpError(400, `That question is worth ${question.points} points.`);
            }
            const points = Math.round(mark.points * 100) / 100;
            if (points !== (oldPoints.get(question.id) ?? 0)) isNews = true;
            await tx
                .insert(attemptAnswers)
                .values({ attemptId: locked.id, questionId: question.id, points })
                .onConflictDoUpdate({
                    target: [attemptAnswers.attemptId, attemptAnswers.questionId],
                    set: { points },
                });
        }

        const [score] = await attemptScores(eq(quizAttempts.id, locked.id), tx);
        if (!isNews || score!.toMark > 0) return;
        const [quiz] = await tx.select().from(quizzes).where(eq(quizzes.id, locked.quizId));
        // Locked, so someone who leaves right now is forgotten after this and not before.
        const [enrolled] = await tx
            .select({ id: enrollments.studentId })
            .from(enrollments)
            .where(and(eq(enrollments.classId, quiz!.classId), eq(enrollments.studentId, locked.studentId)))
            .for('share');
        if (enrolled) {
            await notify(tx, [locked.studentId], {
                kind: 'quiz_grade', refId: quiz!.id, classId: quiz!.classId, title: quiz!.title,
            });
        }
    });
    res.json({ data: { id: attempt.id } });
});

// Gives a student their attempt back, for example after a computer problem.
router.delete('/attempts/:id', staff, async (req, res) => {
    const { attempt } = await findAttempt(parseId(req.params.id), req.user!);
    await db.transaction(async (tx) => {
        await tx.delete(quizAttempts).where(eq(quizAttempts.id, attempt.id));
        // The same notification can also be about another attempt that the teacher has marked.
        const others = await attemptScores(and(
            eq(quizAttempts.quizId, attempt.quizId), eq(quizAttempts.studentId, attempt.studentId),
            exists(tx.select({ one: sql`1` }).from(sql`${attemptAnswers} as marked`).where(
                sql`marked.attempt_id = ${quizAttempts.id} and marked.points is not null`
            ))
        ), tx);
        if (!others.some((other) => other.toMark === 0)) {
            await removeNotifications(tx, ['quiz_grade'], [attempt.quizId], attempt.studentId);
        }
    });
    res.json({ data: { id: attempt.id } });
});

export default router;
