import { and, eq, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { attemptAnswers, classes, questions, quizAttempts, quizzes, type Quiz, type QuizAttempt } from '../db/schema';
import { visibleTo, type CurrentUser, type Tx } from './class-access';
import { HttpError } from './http';

/** Answers sent just before the deadline still count if the network is slow. */
const GRACE_MS = 15_000;

/** An attempt ends when it's handed in or its time runs out, whichever is first. */
export const isFinished = ({ submittedAt, deadline }: Pick<QuizAttempt, 'submittedAt' | 'deadline'>) =>
    Boolean(submittedAt) || (deadline !== null && deadline.getTime() + GRACE_MS < Date.now());

/** The same rule for use in a query. */
export const finishedAttempts = () =>
    or(isNotNull(quizAttempts.submittedAt), lt(quizAttempts.deadline, new Date(Date.now() - GRACE_MS)))!;

export const isClosed = ({ closesAt }: Pick<Quiz, 'closesAt'>) => closesAt !== null && closesAt <= new Date();

/** Reaching the pass mark is enough, even while short answers still have to be marked. */
export const isPassed = ({ score, points }: { score: number; points: number }, { passMark }: Pick<Quiz, 'passMark'>) =>
    score * 100 >= passMark * points;

/** When the next attempt may start, or null if that's now. */
export const retryAt = (
    { retryWaitMinutes }: Pick<Quiz, 'retryWaitMinutes'>,
    attempts: Pick<QuizAttempt, 'submittedAt' | 'deadline'>[]
) => {
    const ended = attempts.filter(isFinished).map(({ submittedAt, deadline }) => (submittedAt ?? deadline)!.getTime());
    const next = Math.max(0, ...ended) + retryWaitMinutes * 60_000;
    return ended.length > 0 && next > Date.now() ? new Date(next) : null;
};

/** Correct answers are shown once a quiz closes or, if it never does, when no attempts are left. */
export const mayShowAnswers = (quiz: Quiz, attemptsUsed: number) =>
    quiz.closesAt ? isClosed(quiz) : quiz.maxAttempts !== null && attemptsUsed >= quiz.maxAttempts;

const answered = sql`trim(coalesce(${attemptAnswers.text}, '')) <> ''`;

/** What an answer is worth. Short answers count as zero until the teacher marks them. */
export const awardedPoints = sql<number>`case
    when ${questions.type} = 'short_answer' then least(coalesce(${attemptAnswers.points}, 0), ${questions.points})
    when ${attemptAnswers.choice} = ${questions.correctOption} then ${questions.points}
    else 0 end`.mapWith(Number);

/** A short answer that the teacher still has to mark. Blank ones don't need it. */
export const needsMarking = sql<boolean>`(${questions.type} = 'short_answer' and ${attemptAnswers.points} is null and ${answered})`;

/**
 * Scores are worked out from the answers every time, so correcting a question re-marks everyone.
 */
export const attemptScores = (where: SQL | undefined, tx: Tx | typeof db = db) =>
    tx
        .select({
            id: quizAttempts.id,
            quizId: quizAttempts.quizId,
            studentId: quizAttempts.studentId,
            number: quizAttempts.number,
            startedAt: quizAttempts.startedAt,
            submittedAt: quizAttempts.submittedAt,
            deadline: quizAttempts.deadline,
            score: sql<number>`sum(${awardedPoints})`.mapWith(Number),
            points: sql<number>`sum(${questions.points})`.mapWith(Number),
            toMark: sql<number>`count(*) filter (where ${needsMarking})`.mapWith(Number),
        })
        .from(quizAttempts)
        .innerJoin(questions, eq(questions.quizId, quizAttempts.quizId))
        .leftJoin(
            attemptAnswers,
            and(eq(attemptAnswers.attemptId, quizAttempts.id), eq(attemptAnswers.questionId, questions.id))
        )
        .where(where)
        .groupBy(quizAttempts.id);

const mayOpen = (id: number, currentUser: CurrentUser) =>
    and(
        eq(quizzes.id, id),
        visibleTo(currentUser),
        currentUser.role === 'student' ? eq(quizzes.status, 'published') : undefined
    );

export const findQuiz = async (id: number, currentUser: CurrentUser) => {
    const [found] = await db
        .select({ quiz: quizzes, className: classes.name })
        .from(quizzes)
        .innerJoin(classes, eq(quizzes.classId, classes.id))
        .where(mayOpen(id, currentUser));
    if (!found) throw new HttpError(404, 'Quiz not found.');
    return found;
};

/** Changing questions and starting attempts both take this lock, so they can't overlap. */
export const lockQuiz = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [found] = await tx
        .select({ quiz: quizzes })
        .from(quizzes)
        .innerJoin(classes, eq(quizzes.classId, classes.id))
        .where(mayOpen(id, currentUser))
        .for('update', { of: quizzes });
    if (!found) throw new HttpError(404, 'Quiz not found.');
    return found.quiz;
};

export const hasAttempts = async (tx: Tx, quizId: number) =>
    (await tx.$count(quizAttempts, eq(quizAttempts.quizId, quizId))) > 0;

/** Questions can't be added or removed once someone has started, or scores couldn't be compared. */
export const requireNoAttempts = async (tx: Tx, quizId: number) => {
    if (await hasAttempts(tx, quizId)) {
        throw new HttpError(409, "Students have started this quiz, so questions can't be added or removed.");
    }
};

/** Finds an attempt: students only their own, staff those in classes they manage. */
export const findAttempt = async (id: number, currentUser: CurrentUser) => {
    const [found] = await db
        .select({ attempt: quizAttempts, quiz: quizzes })
        .from(quizAttempts)
        .innerJoin(quizzes, eq(quizAttempts.quizId, quizzes.id))
        .innerJoin(classes, eq(quizzes.classId, classes.id))
        .where(
            and(
                eq(quizAttempts.id, id),
                visibleTo(currentUser),
                currentUser.role === 'student'
                    ? and(eq(quizAttempts.studentId, currentUser.id), eq(quizzes.status, 'published'))
                    : undefined
            )
        );
    if (!found) throw new HttpError(404, 'Attempt not found.');
    return found;
};

export const lockAttempt = async (tx: Tx, id: number) => {
    const [row] = await tx.select().from(quizAttempts).where(eq(quizAttempts.id, id)).for('update');
    if (!row) throw new HttpError(404, 'Attempt not found.');
    return row;
};

export type AnswerInput = { questionId: number; choice?: number | null | undefined; text?: string | undefined };

/** Saves answers after checking that each one fits its question. */
export const saveAnswers = async (tx: Tx, attempt: QuizAttempt, answers: AnswerInput[]) => {
    if (answers.length === 0) return;
    const ids = answers.map((answer) => answer.questionId);
    const rows = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.quizId, attempt.quizId), inArray(questions.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Keyed by question, because one insert can't touch the same row twice.
    const values = new Map<number, typeof attemptAnswers.$inferInsert>();
    for (const { questionId, choice = null, text = '' } of answers) {
        const question = byId.get(questionId);
        if (!question) throw new HttpError(400, "That question isn't in this quiz.");
        const isText = question.type === 'short_answer';
        if (!isText && choice !== null && choice >= question.options.length) {
            throw new HttpError(400, "That isn't one of the options.");
        }
        values.set(questionId, {
            attemptId: attempt.id, questionId, choice: isText ? null : choice, text: isText ? text : null,
        });
    }

    await tx
        .insert(attemptAnswers)
        .values([...values.values()])
        .onConflictDoUpdate({
            target: [attemptAnswers.attemptId, attemptAnswers.questionId],
            set: { choice: sql`excluded.choice`, text: sql`excluded.text` },
        });
};
