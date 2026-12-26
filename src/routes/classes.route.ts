import express from 'express';
import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { classes, subjects, user } from '../db/schema';
import { HttpError } from '../lib/http';
import { requireRole } from '../middleware/auth';

const router = express.Router();

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM');

const createSchema = z.object({
    name: z.string().trim().min(2).max(50),
    description: z.string().trim().min(5).max(5000),
    subjectId: z.number().int().positive().max(2_147_483_647),
    teacherId: z.string().min(1).optional(),
    capacity: z.number().int().min(1).max(10_000),
    status: z.enum(['active', 'inactive']).default('active'),
    bannerUrl: z.url({ protocol: /^https$/ }).max(2000).nullish(),
    bannerCldPubId: z.string().max(500).nullish(),
    schedules: z
        .array(
            z
                .object({ day: z.enum(DAYS), startTime: time, endTime: time })
                .refine((s) => s.startTime < s.endTime, { path: ['endTime'], message: 'Must be after the start time' })
        )
        .max(30)
        .default([]),
});

// No 0/O or 1/I/L, so codes are easy to read aloud and type.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const createInviteCode = () =>
    Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

router.post('/', requireRole('admin', 'teacher'), async (req, res) => {
    const body = createSchema.parse(req.body);
    const currentUser = req.user!;

    // Teachers create classes for themselves; admins choose the teacher.
    const teacherId = currentUser.role === 'teacher' ? currentUser.id : body.teacherId;
    if (!teacherId) throw new HttpError(400, 'teacherId: Choose a teacher.');

    const created = await db.transaction(async (tx) => {
        const [subject] = await tx.select({ id: subjects.id }).from(subjects).where(eq(subjects.id, body.subjectId));
        if (!subject) throw new HttpError(400, 'subjectId: That subject does not exist.');

        const [teacher] = await tx
            .select({ id: user.id })
            .from(user)
            .where(and(eq(user.id, teacherId), eq(user.role, 'teacher')))
            .for('share');
        if (!teacher) throw new HttpError(400, 'teacherId: That user is not a teacher.');

        // An invite code collision is about a 1 in 850 billion chance per class; retry anyway.
        for (let attempt = 0; attempt < 3; attempt++) {
            const [row] = await tx
                .insert(classes)
                .values({
                    name: body.name,
                    description: body.description,
                    subjectId: body.subjectId,
                    teacherId,
                    capacity: body.capacity,
                    status: body.status,
                    bannerUrl: body.bannerUrl ?? null,
                    bannerCldPubId: body.bannerCldPubId ?? null,
                    schedules: body.schedules,
                    inviteCode: createInviteCode(),
                })
                .onConflictDoNothing({ target: classes.inviteCode })
                .returning({ id: classes.id, inviteCode: classes.inviteCode });
            if (row) return row;
        }
        throw new Error('Could not generate a unique invite code');
    });

    res.status(201).json({ data: created });
});

export default router;
