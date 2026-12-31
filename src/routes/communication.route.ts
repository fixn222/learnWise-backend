import express from 'express';
import { and, asc, count, desc, eq, inArray, isNotNull, max, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { announcements, classes, discussions, enrollments, replies, user } from '../db/schema';
import { findClass, visibleTo, type CurrentUser, type Tx } from '../lib/class-access';
import { HttpError, paginate, paginationSchema, parseId } from '../lib/http';
import {
    correctNotifications, forgetDeletedReplies, notify, notifyStudents, removeNotifications,
} from '../lib/notifications';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin');

const content = z.string().trim().min(1, 'Write something first').max(10_000);
const postSchema = z.object({ title: z.string().trim().min(2).max(255), content });
const replySchema = z.object({ content });

// Null when the author's account was deleted.
const author = { id: user.id, name: user.name, role: user.role };

// ---- Announcements ----

const announcementColumns = {
    id: announcements.id,
    title: announcements.title,
    content: announcements.content,
    createdAt: announcements.createdAt,
    editedAt: announcements.editedAt,
    author,
};

router.get('/classes/:id/announcements', async (req, res) => {
    const { id: classId } = await findClass(parseId(req.params.id), req.user!);
    const { page, limit } = paginationSchema.parse(req.query);
    const where = eq(announcements.classId, classId);
    const [total, data] = await Promise.all([
        db.$count(announcements, where),
        db
            .select(announcementColumns)
            .from(announcements)
            .leftJoin(user, eq(announcements.authorId, user.id))
            .where(where)
            .orderBy(desc(announcements.createdAt), desc(announcements.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, total) });
});

router.post('/classes/:id/announcements', staff, async (req, res) => {
    const body = postSchema.parse(req.body);
    const { id: classId, teacherId } = await findClass(parseId(req.params.id), req.user!);
    const data = await db.transaction(async (tx) => {
        const [row] = await tx.insert(announcements).values({ ...body, classId, authorId: req.user!.id }).returning();
        const news = { kind: 'announcement' as const, refId: row!.id, classId, title: row!.title };
        await notifyStudents(tx, news);
        // When another admin posts, whoever runs the course should know too.
        if (teacherId !== req.user!.id) await notify(tx, [teacherId], news);
        return row;
    });
    res.status(201).json({ data });
});

const lockAnnouncement = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [found] = await tx
        .select({ announcement: announcements })
        .from(announcements)
        .innerJoin(classes, eq(announcements.classId, classes.id))
        .where(and(eq(announcements.id, id), visibleTo(currentUser)))
        .for('update', { of: announcements });
    if (!found) throw new HttpError(404, 'Announcement not found.');
    return found.announcement;
};

router.patch('/announcements/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = postSchema.partial().parse(req.body);
    if (Object.keys(body).length === 0) throw new HttpError(400, 'There is nothing to change.');
    const data = await db.transaction(async (tx) => {
        await lockAnnouncement(tx, id, req.user!);
        const [row] = await tx
            .update(announcements)
            .set({ ...body, editedAt: new Date() })
            .where(eq(announcements.id, id))
            .returning();
        if (body.title) await correctNotifications(tx, ['announcement'], id, { title: body.title });
        return row;
    });
    res.json({ data });
});

router.delete('/announcements/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const data = await db.transaction(async (tx) => {
        const row = await lockAnnouncement(tx, id, req.user!);
        await removeNotifications(tx, ['announcement'], [id]);
        await tx.delete(announcements).where(eq(announcements.id, id));
        return row;
    });
    res.json({ data });
});

// ---- Discussions ----

const isStaff = (currentUser: CurrentUser) => currentUser.role !== 'student';

const discussionColumns = {
    id: discussions.id,
    title: discussions.title,
    content: discussions.content,
    locked: discussions.locked,
    createdAt: discussions.createdAt,
    editedAt: discussions.editedAt,
    lastPostAt: discussions.lastPostAt,
    author,
};

router.get('/classes/:id/discussions', async (req, res) => {
    const { id: classId } = await findClass(parseId(req.params.id), req.user!);
    const { page, limit } = paginationSchema.parse(req.query);
    const where = eq(discussions.classId, classId);
    const [total, data] = await Promise.all([
        db.$count(discussions, where),
        db
            .select({ ...discussionColumns, replyCount: count(replies.id) })
            .from(discussions)
            .leftJoin(user, eq(discussions.authorId, user.id))
            .leftJoin(replies, eq(replies.discussionId, discussions.id))
            .where(where)
            .groupBy(discussions.id, user.id)
            .orderBy(desc(discussions.lastPostAt), desc(discussions.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, total) });
});

// Everyone in the course can start one. An admin's goes to the learners, a learner's to whoever runs the course.
router.post('/classes/:id/discussions', async (req, res) => {
    const body = postSchema.parse(req.body);
    const currentUser = req.user!;
    const { id: classId, teacherId } = await findClass(parseId(req.params.id), currentUser);
    const data = await db.transaction(async (tx) => {
        const [row] = await tx.insert(discussions).values({ ...body, classId, authorId: currentUser.id }).returning();
        const news = { kind: 'discussion' as const, refId: row!.id, classId, title: row!.title };
        if (isStaff(currentUser)) await notifyStudents(tx, news);
        if (teacherId !== currentUser.id) await notify(tx, [teacherId], news);
        return row;
    });
    res.status(201).json({ data });
});

router.get('/discussions/:id', async (req, res) => {
    const [data] = await db
        .select({ ...discussionColumns, class: { id: classes.id, name: classes.name } })
        .from(discussions)
        .innerJoin(classes, eq(discussions.classId, classes.id))
        .leftJoin(user, eq(discussions.authorId, user.id))
        .where(and(eq(discussions.id, parseId(req.params.id)), visibleTo(req.user!)));
    if (!data) throw new HttpError(404, 'Discussion not found.');
    res.json({ data });
});

const lockDiscussion = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [found] = await tx
        .select({ discussion: discussions })
        .from(discussions)
        .innerJoin(classes, eq(discussions.classId, classes.id))
        .where(and(eq(discussions.id, id), visibleTo(currentUser)))
        .for('update', { of: discussions });
    if (!found) throw new HttpError(404, 'Discussion not found.');
    return found.discussion;
};

const requireOpen = (discussion: { locked: boolean }, currentUser: CurrentUser) => {
    if (discussion.locked && !isStaff(currentUser)) throw new HttpError(409, 'This discussion is locked.');
};

const requireAuthor = (post: { authorId: string | null }, currentUser: CurrentUser) => {
    if (post.authorId !== currentUser.id) throw new HttpError(403, 'You can only edit your own posts.');
};

// Authors edit their own words. Staff can lock, but can't put words in someone's mouth.
router.patch('/discussions/:id', async (req, res) => {
    const id = parseId(req.params.id);
    const { locked, ...text } = postSchema.extend({ locked: z.boolean() }).partial().parse(req.body);
    const currentUser = req.user!;
    const data = await db.transaction(async (tx) => {
        const discussion = await lockDiscussion(tx, id, currentUser);
        const isEdit = Object.keys(text).length > 0;
        if (locked !== undefined && !isStaff(currentUser)) throw new HttpError(403, 'Only admins can lock a discussion.');
        if (isEdit) {
            requireAuthor(discussion, currentUser);
            requireOpen(discussion, currentUser);
        }
        const [row] = await tx
            .update(discussions)
            .set({
                ...text,
                ...(isEdit ? { editedAt: new Date() } : {}),
                ...(locked === undefined ? {} : { locked }),
            })
            .where(eq(discussions.id, id))
            .returning();
        if (text.title) await correctNotifications(tx, ['discussion', 'reply'], id, { title: text.title });
        return row;
    });
    res.json({ data });
});

router.delete('/discussions/:id', async (req, res) => {
    const id = parseId(req.params.id);
    const currentUser = req.user!;
    const data = await db.transaction(async (tx) => {
        const discussion = await lockDiscussion(tx, id, currentUser);
        if (!isStaff(currentUser)) {
            if (discussion.authorId !== currentUser.id) throw new HttpError(403, 'You can only delete your own posts.');
            requireOpen(discussion, currentUser);
            const answered = await tx.$count(replies, eq(replies.discussionId, id));
            if (answered) throw new HttpError(409, 'This already has replies, so only an admin can delete it.');
        }
        await removeNotifications(tx, ['discussion', 'reply'], [id]);
        await tx.delete(discussions).where(eq(discussions.id, id));
        return discussion;
    });
    res.json({ data });
});

// ---- Replies ----

router.get('/discussions/:id/replies', async (req, res) => {
    const id = parseId(req.params.id);
    const { page, limit } = paginationSchema.parse(req.query);
    const [found] = await db
        .select({ id: discussions.id })
        .from(discussions)
        .innerJoin(classes, eq(discussions.classId, classes.id))
        .where(and(eq(discussions.id, id), visibleTo(req.user!)));
    if (!found) throw new HttpError(404, 'Discussion not found.');

    const where = eq(replies.discussionId, id);
    const [total, data] = await Promise.all([
        db.$count(replies, where),
        db
            .select({ id: replies.id, content: replies.content, createdAt: replies.createdAt, editedAt: replies.editedAt, author })
            .from(replies)
            .leftJoin(user, eq(replies.authorId, user.id))
            .where(where)
            .orderBy(asc(replies.createdAt), asc(replies.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, total) });
});

/** Who should hear about a new reply: everyone who posted here and can still open the class. */
const participants = async (tx: Tx, discussion: typeof discussions.$inferSelect, exceptId: string) => {
    const inClass = tx
        .select({ id: enrollments.studentId })
        .from(enrollments)
        .where(eq(enrollments.classId, discussion.classId));
    const teacher = tx.select({ id: classes.teacherId }).from(classes).where(eq(classes.id, discussion.classId));
    const posted = tx
        .select({ id: replies.authorId })
        .from(replies)
        .where(and(eq(replies.discussionId, discussion.id), isNotNull(replies.authorId)));

    const rows = await tx
        .select({ id: user.id })
        .from(user)
        .where(and(
            ne(user.id, exceptId),
            or(inArray(user.id, posted), eq(user.id, discussion.authorId ?? '')),
            or(eq(user.role, 'admin'), inArray(user.id, teacher), inArray(user.id, inClass))
        ));
    return rows.map((row) => row.id);
};

router.post('/discussions/:id/replies', async (req, res) => {
    const discussionId = parseId(req.params.id);
    const body = replySchema.parse(req.body);
    const currentUser = req.user!;
    const data = await db.transaction(async (tx) => {
        const discussion = await lockDiscussion(tx, discussionId, currentUser);
        requireOpen(discussion, currentUser);
        const [row] = await tx.insert(replies).values({ ...body, discussionId, authorId: currentUser.id }).returning();
        await tx.update(discussions).set({ lastPostAt: row!.createdAt }).where(eq(discussions.id, discussionId));
        await notify(tx, await participants(tx, discussion, currentUser.id), {
            kind: 'reply', refId: discussionId, classId: discussion.classId, title: discussion.title,
        });
        return row;
    });
    res.status(201).json({ data });
});

/** Finds a reply the user can see, and locks its discussion so it can't be locked meanwhile. */
const lockReply = async (tx: Tx, id: number, currentUser: CurrentUser) => {
    const [reply] = await tx.select().from(replies).where(eq(replies.id, id));
    if (!reply) throw new HttpError(404, 'Reply not found.');
    const discussion = await lockDiscussion(tx, reply.discussionId, currentUser);
    requireOpen(discussion, currentUser);
    return { reply, discussion };
};

router.patch('/replies/:id', async (req, res) => {
    const id = parseId(req.params.id);
    const body = replySchema.parse(req.body);
    const data = await db.transaction(async (tx) => {
        requireAuthor((await lockReply(tx, id, req.user!)).reply, req.user!);
        const [row] = await tx.update(replies).set({ ...body, editedAt: new Date() }).where(eq(replies.id, id)).returning();
        if (!row) throw new HttpError(404, 'Reply not found.');
        return row;
    });
    res.json({ data });
});

router.delete('/replies/:id', async (req, res) => {
    const id = parseId(req.params.id);
    const currentUser = req.user!;
    await db.transaction(async (tx) => {
        const { reply, discussion } = await lockReply(tx, id, currentUser);
        if (!isStaff(currentUser) && reply.authorId !== currentUser.id) {
            throw new HttpError(403, 'You can only delete your own posts.');
        }
        await tx.delete(replies).where(eq(replies.id, id));
        const [last] = await tx
            .select({ at: max(replies.createdAt) })
            .from(replies)
            .where(eq(replies.discussionId, discussion.id));
        await tx
            .update(discussions)
            .set({ lastPostAt: last?.at ?? discussion.createdAt })
            .where(eq(discussions.id, discussion.id));
        await forgetDeletedReplies(tx, discussion.id);
    });
    res.json({ data: { id } });
});

export default router;
