import express from "express";
import { and, count, desc, eq, getTableColumns, ilike, or } from "drizzle-orm";
import { z } from "zod";
import { classes, roleEnum, user } from "../db/schema";
import { db } from "../db";
import { contains, HttpError, paginate, paginationSchema, searchSchema } from "../lib/http";
import { requireRole } from "../middleware/auth";

const router = express.Router();

// User records include email addresses, so all of these are admin-only.
router.use(requireRole('admin'));

const role = z.enum(roleEnum.enumValues);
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

// Change a user's role, e.g. promote a student to teacher
router.patch("/:id", async (req, res) => {
    const { role: newRole } = z.strictObject({ role }).parse(req.body);
    const id = req.params.id;

    // Guarantees there is always at least one admin left.
    if (id === req.user?.id) throw new HttpError(409, "You can't change your own role.");

    const updated = await db.transaction(async (tx) => {
        // Locked so a class can't be assigned to this user while the role changes.
        const [target] = await tx.select().from(user).where(eq(user.id, id)).for('update');
        if (!target) throw new HttpError(404, 'User not found.');

        if (target.role === 'teacher' && newRole !== 'teacher') {
            const [owned] = await tx.select({ total: count() }).from(classes).where(eq(classes.teacherId, id));
            if (owned?.total) {
                throw new HttpError(409, 'Reassign this teacher\'s classes before changing their role.');
            }
        }

        const [row] = await tx.update(user).set({ role: newRole }).where(eq(user.id, id)).returning();
        return row;
    });

    res.json({ data: updated });
});

export default router;
