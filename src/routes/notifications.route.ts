import express from 'express';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { classes, notifications, user } from '../db/schema';
import { paginate, paginationSchema } from '../lib/http';
import { isOpenable, notificationText } from '../lib/notifications';

const router = express.Router();

const unreadBy = (userId: string) => and(eq(notifications.userId, userId), isNull(notifications.readAt), isOpenable());

router.get('/notifications', async (req, res) => {
    const { page, limit } = paginationSchema.parse(req.query);
    const where = and(eq(notifications.userId, req.user!.id), isOpenable());
    const [total, rows] = await Promise.all([
        db.$count(notifications, where),
        db
            .select({
                id: notifications.id,
                kind: notifications.kind,
                refId: notifications.refId,
                title: notifications.title,
                dueAt: notifications.dueAt,
                createdAt: notifications.createdAt,
                readAt: notifications.readAt,
                class: { id: classes.id, name: classes.name },
            })
            .from(notifications)
            .innerJoin(classes, eq(notifications.classId, classes.id))
            .where(where)
            .orderBy(desc(notifications.createdAt), desc(notifications.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    const data = rows.map(({ title, ...row }) => ({ ...row, text: notificationText(row.kind, title) }));
    res.json({ data, pagination: paginate(page, limit, total) });
});

// Small and separate, because every open page asks for it regularly.
router.get('/notifications/unread', async (req, res) => {
    res.json({ data: { id: 'unread', count: await db.$count(notifications, unreadBy(req.user!.id)) } });
});

router.post('/notifications/read', async (req, res) => {
    const { ids } = z.object({ ids: z.array(z.number().int().positive()).max(100).optional() }).parse(req.body);
    await db
        .update(notifications)
        .set({ readAt: new Date() })
        .where(and(unreadBy(req.user!.id), ids ? inArray(notifications.id, ids) : undefined));
    res.json({ data: { id: 'read' } });
});

router.get('/settings/notifications', async (req, res) => {
    const [row] = await db.select({ emailSummary: user.emailSummary }).from(user).where(eq(user.id, req.user!.id));
    res.json({ data: { id: 'notifications', ...row } });
});

router.patch('/settings/notifications', async (req, res) => {
    const { emailSummary } = z.object({ emailSummary: z.boolean() }).parse(req.body);
    await db.update(user).set({ emailSummary }).where(eq(user.id, req.user!.id));
    res.json({ data: { id: 'notifications', emailSummary } });
});

export default router;
