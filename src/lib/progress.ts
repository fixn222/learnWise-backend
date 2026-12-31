import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
    attemptAnswers, classes, courseCompletions, enrollments, lessonProgress, lessons, modules, questions, quizAttempts, quizzes,
} from '../db/schema';
import { issueCertificate } from './certificates';
import { completedLessonCount, publishedLessonCount } from './lessons';
import { awardedPoints, finishedAttempts } from './quizzes';

type Id = number | AnyColumn;
type StudentId = string | AnyColumn;

/** Quizzes a learner has to pass: the published ones inside a module. */
const requiredInClass = (classId: Id) => sql`
    from ${quizzes} inner join ${modules} on ${modules.id} = ${quizzes.moduleId}
    where ${modules.classId} = ${classId} and ${quizzes.status} = 'published'`;

/** Whether any finished attempt reached the pass mark. For queries on quizzes joined with another table. */
export const passedBy = (studentId: StudentId): SQL<boolean> => sql<boolean>`exists (
    select 1 from ${quizAttempts}
    inner join ${questions} on ${questions.quizId} = ${quizAttempts.quizId}
    left join ${attemptAnswers}
        on ${attemptAnswers.attemptId} = ${quizAttempts.id} and ${attemptAnswers.questionId} = ${questions.id}
    where ${quizAttempts.quizId} = ${quizzes.id} and ${quizAttempts.studentId} = ${studentId} and ${finishedAttempts()}
    group by ${quizAttempts.id}
    having sum(${awardedPoints}) * 100 >= ${quizzes.passMark} * sum(${questions.points})
)`;

export const requiredQuizCount = (classId: Id) =>
    sql<number>`(select count(*) ${requiredInClass(classId)})`.mapWith(Number);

export const passedQuizCount = (classId: Id, studentId: StudentId) =>
    sql<number>`(select count(*) ${requiredInClass(classId)} and ${passedBy(studentId)})`.mapWith(Number);

export type Step = { kind: 'lesson' | 'quiz'; id: number };

/** Where "Continue learning" goes. In each module the lessons come first, then the quizzes. */
export const nextStep = (classId: Id, studentId: string) => sql<Step | null>`(
    select json_build_object('kind', step.kind, 'id', step.id) from (
        select 'lesson' as kind, ${lessons.id} as id, ${modules.position} as module_position, ${modules.id} as module_id,
            0 as part, ${lessons.position} as position
        from ${lessons} inner join ${modules} on ${modules.id} = ${lessons.moduleId}
        where ${modules.classId} = ${classId} and ${lessons.status} = 'published' and not exists (
            select 1 from ${lessonProgress}
            where ${lessonProgress.lessonId} = ${lessons.id} and ${lessonProgress.studentId} = ${studentId}
        )
        union all
        select 'quiz', ${quizzes.id}, ${modules.position}, ${modules.id}, 1, ${quizzes.id}
        ${requiredInClass(classId)} and not ${passedBy(studentId)}
    ) as step
    order by step.module_position, step.module_id, step.part, step.position, step.id limit 1
)`;

/** When this learner finished the course. Empty if they haven't. */
export const completedAt = (classId: Id, studentId: StudentId) =>
    sql<Date | null>`(
        select ${courseCompletions.completedAt} from ${courseCompletions}
        where ${courseCompletions.classId} = ${classId} and ${courseCompletions.studentId} = ${studentId}
    )`.mapWith(courseCompletions.completedAt);

/**
 * Remembers that a learner finished: every lesson completed and every quiz passed. It's never taken
 * back, so lessons added later don't undo it. They also get their certificate. Safe to call at any time.
 */
export const recordCompletion = async (classId: number, studentId: string) => {
    const [progress] = await db
        .select({
            lessons: publishedLessonCount(classId),
            completed: completedLessonCount(classId, studentId),
            quizzes: requiredQuizCount(classId),
            passed: passedQuizCount(classId, studentId),
            completedAt: completedAt(classId, studentId),
        })
        .from(enrollments)
        // The join also makes Drizzle write out table names, which the counts above need.
        .innerJoin(classes, eq(enrollments.classId, classes.id))
        .where(and(eq(enrollments.classId, classId), eq(enrollments.studentId, studentId)));
    if (!progress) return;
    if (!progress.completedAt) {
        if (progress.lessons === 0) return;
        if (progress.completed < progress.lessons || progress.passed < progress.quizzes) return;
        await db.insert(courseCompletions).values({ classId, studentId }).onConflictDoNothing();
    }
    await issueCertificate(classId, studentId);
};
