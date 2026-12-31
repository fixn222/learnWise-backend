// Demo data for development. Safe to run again: existing rows are left alone.
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { env } from '../config/env';
import { db, pool } from '../db';
import {
    account, announcements, assignments, classes, departments, discussions, enrollments, lessons, modules, questions,
    quizzes, replies, subjects, user,
} from '../db/schema';
import { auth } from '../lib/auth';

if (env.isProduction) {
    throw new Error('Refusing to seed in production: the demo accounts have a public password.');
}

const PASSWORD = 'learnwise-demo';

const people = [
    { name: 'Demo Admin', email: 'admin@learnwise.test', role: 'admin' },
    { name: 'Tara Teacher', email: 'teacher@learnwise.test', role: 'teacher' },
    { name: 'Theo Teacher', email: 'teacher2@learnwise.test', role: 'teacher' },
    { name: 'Sam Student', email: 'student@learnwise.test', role: 'student' },
    { name: 'Sofia Student', email: 'student2@learnwise.test', role: 'student' },
] as const;

const departmentRows = [
    { code: 'CS', name: 'Computer Science', description: 'Programming, systems and data' },
    { code: 'MATH', name: 'Mathematics', description: 'Pure and applied mathematics' },
    { code: 'PHYS', name: 'Physics', description: 'Matter, energy and motion' },
    { code: 'ENG', name: 'English', description: 'Language and literature' },
];

const subjectRows = [
    { department: 'CS', code: 'CS101', name: 'Introduction to Computer Science', description: 'Core ideas of computing and programming.' },
    { department: 'CS', code: 'CS201', name: 'Data Structures', description: 'Lists, trees, graphs and when to use them.' },
    { department: 'MATH', code: 'MATH101', name: 'Calculus I', description: 'Limits, derivatives and integrals.' },
    { department: 'PHYS', code: 'PHYS101', name: 'Classical Mechanics', description: 'The motion of particles and bodies.' },
    { department: 'ENG', code: 'ENG101', name: 'Academic Writing', description: 'Planning, writing and revising essays.' },
];

const classRows = [
    { subject: 'CS101', teacher: 'teacher@learnwise.test', inviteCode: 'DEMOCS22', name: 'Intro to CS - Section A', day: 'Monday' },
    { subject: 'MATH101', teacher: 'teacher2@learnwise.test', inviteCode: 'DEMOMA22', name: 'Calculus I - Section A', day: 'Tuesday' },
];

const need = <T>(map: Map<string, T>, key: string): T => {
    const value = map.get(key);
    if (value === undefined) throw new Error(`Seed row "${key}" is missing`);
    return value;
};

const password = await (await auth.$context).password.hash(PASSWORD);

await db.transaction(async (tx) => {
    for (const person of people) {
        const [created] = await tx
            .insert(user)
            .values({ ...person, id: randomUUID(), emailVerified: true })
            .onConflictDoNothing()
            .returning({ id: user.id });
        if (created) {
            await tx.insert(account).values({
                id: randomUUID(), accountId: created.id, providerId: 'credential', userId: created.id, password,
            });
        }
    }
    const users = await tx.select().from(user).where(inArray(user.email, people.map((p) => p.email)));
    const userIds = new Map(users.map((u) => [u.email, u.id]));

    await tx.insert(departments).values(departmentRows).onConflictDoNothing();
    const departmentIds = new Map((await tx.select().from(departments)).map((d) => [d.code, d.id]));

    await tx
        .insert(subjects)
        .values(subjectRows.map(({ department, ...s }) => ({ ...s, departmentId: need(departmentIds, department) })))
        .onConflictDoNothing();
    const subjectIds = new Map((await tx.select().from(subjects)).map((s) => [s.code, s.id]));

    const created = await tx
        .insert(classes)
        .values(classRows.map((c) => ({
            name: c.name,
            inviteCode: c.inviteCode,
            description: 'A demo class.',
            subjectId: need(subjectIds, c.subject),
            teacherId: need(userIds, c.teacher),
            schedules: [{ day: c.day, startTime: '09:00', endTime: '10:30' }],
        })))
        .onConflictDoNothing()
        .returning({ id: classes.id });

    if (created.length > 0) {
        const students = people.filter((p) => p.role === 'student');
        await tx.insert(enrollments).values(
            created.flatMap((c) => students.map((s) => ({ classId: c.id, studentId: need(userIds, s.email) })))
        );
    }

    // Lessons for the demo CS class, unless someone has already added some.
    const [demoClass] = await tx.select({ id: classes.id }).from(classes).where(eq(classes.inviteCode, 'DEMOCS22'));
    if (demoClass && !(await tx.$count(modules, eq(modules.classId, demoClass.id)))) {
        const [basics, loops] = await tx
            .insert(modules)
            .values([
                { classId: demoClass.id, title: 'Getting started', position: 1 },
                { classId: demoClass.id, title: 'Repeating things', position: 2 },
            ])
            .returning({ id: modules.id });

        await tx.insert(lessons).values([
            {
                moduleId: basics!.id,
                title: 'What is a program?',
                position: 1,
                status: 'published',
                content: '<p>A program is a list of <strong>instructions</strong> that a computer follows in order.</p><h2>Try it</h2><ol><li>Write down the steps to make tea.</li><li>Give them to a friend and see what they get wrong.</li></ol>',
            },
            {
                moduleId: basics!.id,
                title: 'Variables',
                position: 2,
                status: 'published',
                content: '<p>A variable is a name for a value, so you can use it again later.</p><pre><code>score = 10\nscore = score + 5</code></pre>',
                links: [{ title: 'Python tutorial: numbers', url: 'https://docs.python.org/3/tutorial/introduction.html' }],
            },
            {
                moduleId: loops!.id,
                title: 'Loops',
                position: 1,
                status: 'published',
                content: '<p>A loop repeats instructions until you tell it to stop.</p>',
            },
            {
                moduleId: loops!.id,
                title: 'Nested loops',
                position: 2,
                content: '<p>This one is still a draft, so students can\'t see it.</p>',
            },
        ]);
        await tx.update(classes).set({ publishedAt: new Date(), estimatedHours: 2 }).where(eq(classes.id, demoClass.id));
    }

    if (demoClass && !(await tx.$count(announcements, eq(announcements.classId, demoClass.id)))) {
        await tx.insert(announcements).values({
            classId: demoClass.id,
            authorId: need(userIds, 'teacher@learnwise.test'),
            title: 'Welcome to the class',
            content: 'Start with the first lesson, then try the quiz. Ask anything in Discussions.',
        });
        const [topic] = await tx
            .insert(discussions)
            .values({
                classId: demoClass.id,
                authorId: need(userIds, 'student@learnwise.test'),
                title: 'Which editor should I use?',
                content: 'Is there one you recommend for beginners?',
            })
            .returning({ id: discussions.id });
        await tx.insert(replies).values({
            discussionId: topic!.id,
            authorId: need(userIds, 'teacher@learnwise.test'),
            content: 'VS Code is free and works well. Any text editor is fine though.',
        });
    }

    // An assignment and a quiz, unless the class already has some.
    const hasWork = demoClass
        && ((await tx.$count(assignments, eq(assignments.classId, demoClass.id)))
            || (await tx.$count(quizzes, eq(quizzes.classId, demoClass.id))));
    if (demoClass && !hasWork) {
        await tx.insert(assignments).values({
            classId: demoClass.id,
            title: 'Your first program',
            instructions: '<p>Write a program that asks for a name and says hello. Hand in your code.</p>',
            points: 20,
            dueAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            status: 'published',
        });
        const [quiz] = await tx
            .insert(quizzes)
            .values({
                classId: demoClass.id,
                title: 'Variables quiz',
                instructions: '<p>Three quick questions.</p>',
                timeLimitMinutes: 10,
                maxAttempts: 2,
                status: 'published',
            })
            .returning({ id: quizzes.id });
        await tx.insert(questions).values([
            {
                quizId: quiz!.id, type: 'multiple_choice', position: 1, points: 2, correctOption: 1,
                prompt: 'After x = 2 and x = x + 3, what is x?', options: ['2', '5', '23'],
            },
            {
                quizId: quiz!.id, type: 'true_false', position: 2, points: 1, correctOption: 0,
                prompt: "A variable's value can change.", options: ['True', 'False'],
            },
            {
                quizId: quiz!.id, type: 'short_answer', position: 3, points: 2,
                prompt: 'Why use a variable instead of typing the value again?',
                sampleAnswer: 'You only change it in one place, and the name explains what it means.',
            },
        ]);
    }
});

console.log(`Demo data ready. Password for every account: ${PASSWORD}`);
people.forEach((p) => console.log(`  ${p.role.padEnd(8)} ${p.email}`));

await pool.end();
