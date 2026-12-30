import express from "express";
import { randomUUID } from "node:crypto";
import { and, count, desc, eq, getTableColumns, ilike, or } from "drizzle-orm";
import { z } from "zod";
import { classes, enrollments, roleEnum, user } from "../db/schema";
import { db } from "../db";
import { env } from "../config/env";
import { filesFromStudent } from "../lib/assignments";
import { auth } from "../lib/auth";
import { contains, HttpError, paginate, paginationSchema, searchSchema } from "../lib/http";
import { forgetAllClasses } from "../lib/notifications";
import { removeStoredFiles } from "../lib/storage";
import { requireRole } from "../middleware/auth";

const router = express.Router();

// User records include email addresses, so all of these are admin-only.
router.use(requireRole('admin'));

const role = z.enum(roleEnum.enumValues);
const name = z.string().trim().min(2).max(100);
const listQuery = paginationSchema.extend({ search: searchSchema, role: role.optional() });

// Get all users with optional search, filtering and pagination
router.get("/", async (req, res) => {
    const { page, limit, search, role } = listQuery.parse(req.query);

    const where = and(
        search ? or(ilike(user.name, contains(search)), ilike(user.email, contains(search))) : undefined,
        role ? eq(user.role, role) : undefined
    );

    const [totals, data] = await Promise.all([
        db.select({ total: count() }).from(user).where(where),
        db
            .select(getTableColumns(user))
            .from(user)
            .where(where)
            .orderBy(desc(user.createdAt), desc(user.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);

    res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

router.get("/:id", async (req, res) => {
    const [data] = await db.select().from(user).where(eq(user.id, req.params.id));
    if (!data) throw new HttpError(404, 'User not found.');
    res.json({ data });
});

// Invite someone. They get an email with a link to choose their own password.
router.post("/", async (req, res) => {
    const body = z.object({ name, email: z.email().max(255).toLowerCase(), role }).parse(req.body);

    const [data] = await db
        .insert(user)
        .values({ ...body, id: randomUUID(), emailVerified: false })
        .onConflictDoNothing({ target: user.email })
        .returning();
    if (!data) throw new HttpError(409, 'Someone with that email already has an account.');

    await auth.api.requestPasswordReset({
        body: { email: data.email, redirectTo: `${env.FRONTEND_URL}/reset-password` },
    });

    res.status(201).json({ data });
});

// Change a user's name or role, e.g. promote a student to teacher
router.patch("/:id", async (req, res) => {
    const body = z.object({ name, role }).partial().parse(req.body);
    const id = req.params.id;

    const data = await db.transaction(async (tx) => {
        // Locked so nobody can add this user to a class while the role changes.
        const [target] = await tx.select().from(user).where(eq(user.id, id)).for('update');
        if (!target) throw new HttpError(404, 'User not found.');

        if (body.role && body.role !== target.role) {
            // Guarantees there is always at least one admin left.
            if (id === req.user?.id) throw new HttpError(409, "You can't change your own role.");

            if (await tx.$count(classes, eq(classes.teacherId, id))) {
                throw new HttpError(409, 'Reassign this teacher\'s classes before changing their role.');
            }
            if (await tx.$count(enrollments, eq(enrollments.studentId, id))) {
                throw new HttpError(409, 'Remove this student from their classes before changing their role.');
            }
        }

        if (target.role === 'admin' && body.role && body.role !== 'admin') await forgetAllClasses(tx, id);
        const [row] = await tx.update(user).set(body).where(eq(user.id, id)).returning();
        return row;
    });

    res.json({ data });
});

// Deletes the account, its sessions and its enrollments
router.delete("/:id", async (req, res) => {
    const id = req.params.id;
    if (id === req.user?.id) throw new HttpError(409, "You can't delete your own account.");

    const { data, files } = await db.transaction(async (tx) => {
        const [target] = await tx.select().from(user).where(eq(user.id, id)).for('update');
        if (!target) throw new HttpError(404, 'User not found.');
        if (await tx.$count(classes, eq(classes.teacherId, id))) {
            throw new HttpError(409, 'Reassign this teacher\'s classes before deleting them.');
        }
        const files = await filesFromStudent(tx, id);
        await tx.delete(user).where(eq(user.id, id));
        return { data: target, files };
    });
    await removeStoredFiles(files);

    res.json({ data });
});

export default router;
