import { and, asc, eq, inArray, sum } from 'drizzle-orm';
import { db } from '../db';
import { assignments, enrollments, questions, quizAttempts, quizzes, submissions, user } from '../db/schema';
import { isLate } from './assignments';
import { attemptScores, finishedAttempts, isClosed } from './quizzes';

export type Work = {
    key: string;
    kind: 'assignment' | 'quiz';
    id: number;
    title: string;
    points: number;
    dueAt: Date | null;
};

export type Grade = {
    /** `submitted` means the teacher still has something to mark. */
    status: 'todo' | 'missing' | 'submitted' | 'graded';
    score: number | null;
    late: boolean;
};

const round = (value: number) => Math.round(value * 100) / 100;

/** Oldest deadline first, then work without one. */
export const byDueDate = (a: Pick<Work, 'dueAt' | 'id'>, b: Pick<Work, 'dueAt' | 'id'>) =>
    (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity) || a.id - b.id || 0;

/**
 * Every grade in a class, or one student's. The class page, gradebook and CSV all use this,
 * so they always agree. Only published work counts.
 */
export const classGrades = async (classId: number, studentId?: string) => {
    const [assignmentRows, quizRows, people, submissionRows, attempts] = await Promise.all([
        db.select().from(assignments).where(and(eq(assignments.classId, classId), eq(assignments.status, 'published'))),
        db
            .select({ quiz: quizzes, points: sum(questions.points).mapWith(Number) })
            .from(quizzes)
            .innerJoin(questions, eq(questions.quizId, quizzes.id))
            .where(and(eq(quizzes.classId, classId), eq(quizzes.status, 'published')))
            .groupBy(quizzes.id),
        db
            .select({ id: user.id, name: user.name, email: user.email })
            .from(enrollments)
            .innerJoin(user, eq(enrollments.studentId, user.id))
            .where(and(eq(enrollments.classId, classId), studentId ? eq(user.id, studentId) : undefined))
            .orderBy(asc(user.name), asc(user.id)),
        db
            .select({ submission: submissions })
            .from(submissions)
            .innerJoin(assignments, eq(submissions.assignmentId, assignments.id))
            .where(and(eq(assignments.classId, classId), studentId ? eq(submissions.studentId, studentId) : undefined)),
        attemptScores(
            and(
                inArray(
                    quizAttempts.quizId,
                    db.select({ id: quizzes.id }).from(quizzes).where(eq(quizzes.classId, classId))
                ),
                finishedAttempts(),
                studentId ? eq(quizAttempts.studentId, studentId) : undefined
            )
        ),
    ]);

    const work: Work[] = [
        ...assignmentRows.map(({ id, title, points, dueAt }) => ({
            key: `assignment-${id}`, kind: 'assignment' as const, id, title, points, dueAt,
        })),
        ...quizRows.map(({ quiz, points }) => ({
            key: `quiz-${quiz.id}`, kind: 'quiz' as const, id: quiz.id, title: quiz.title, points, dueAt: quiz.closesAt,
        })),
    ].sort(byDueDate);

    const submissionOf = new Map(submissionRows.map(({ submission: s }) => [`${s.assignmentId} ${s.studentId}`, s]));
    const attemptsOf = new Map<string, typeof attempts>();
    for (const attempt of attempts) {
        const key = `${attempt.quizId} ${attempt.studentId}`;
        attemptsOf.set(key, [...(attemptsOf.get(key) ?? []), attempt]);
    }

    const gradeFor = (item: Work, person: string): Grade => {
        const overdue = isClosed({ closesAt: item.dueAt });

        if (item.kind === 'assignment') {
            const submission = submissionOf.get(`${item.id} ${person}`);
            const late = isLate(submission?.submittedAt ?? null, item.dueAt);
            if (submission && submission.grade !== null) return { status: 'graded', score: submission.grade, late };
            if (submission?.submittedAt) return { status: 'submitted', score: null, late };
            return { status: overdue ? 'missing' : 'todo', score: null, late: false };
        }

        const finished = attemptsOf.get(`${item.id} ${person}`) ?? [];
        if (finished.length === 0) return { status: overdue ? 'missing' : 'todo', score: null, late: false };
        // The best attempt counts, leaving out any that aren't fully marked yet.
        const marked = finished.filter((attempt) => attempt.toMark === 0).map((attempt) => attempt.score);
        return {
            status: marked.length === finished.length ? 'graded' : 'submitted',
            score: marked.length > 0 ? round(Math.max(...marked)) : null,
            late: false,
        };
    };

    const students = people.map((person) => {
        const grades = Object.fromEntries(work.map((item) => [item.key, gradeFor(item, person.id)]));
        // Only graded work counts, so nobody's average drops while the teacher is still marking.
        const counted = work.filter((item) => grades[item.key]!.score !== null);
        const possible = counted.reduce((total, item) => total + item.points, 0);
        const earned = counted.reduce((total, item) => total + grades[item.key]!.score!, 0);
        return { ...person, grades, average: possible > 0 ? round((earned / possible) * 100) : null };
    });

    return { work, students };
};
