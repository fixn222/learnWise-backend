import express from 'express';
import { asc, count, eq, getTableColumns, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { departments, subjects } from '../db/schema';
import { contains, HttpError, paginate, paginationSchema, parseId, searchSchema } from '../lib/http';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const admin = requireRole('admin');

const listQuery = paginationSchema.extend({ search: searchSchema });
const bodySchema = z.object({
    name: z.string().trim().min(2).max(255),
    code: z.string().trim().min(2).max(50).toUpperCase(),
    description: z.string().trim().max(255).nullish(),
});

router.get('/', async (req, res) => {
    const { page, limit, search } = listQuery.parse(req.query);
    const where = search
        ? or(ilike(departments.name, contains(search)), ilike(departments.code, contains(search)))
        : undefined;

    const [totals, data] = await Promise.all([
        db.select({ total: count() }).from(departments).where(where),
        db
            .select({
                ...getTableColumns(departments),
                subjectCount: db.$count(subjects, eq(subjects.departmentId, departments.id)),
            })
            .from(departments)
            .where(where)
            .orderBy(asc(departments.name), asc(departments.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);

    res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

router.get('/:id', async (req, res) => {
    const [data] = await db.select().from(departments).where(eq(departments.id, parseId(req.params.id)));
    if (!data) throw new HttpError(404, 'Department not found.');
    res.json({ data });
});

router.post('/', admin, async (req, res) => {
    const [data] = await db.insert(departments).values(bodySchema.parse(req.body)).returning();
    res.status(201).json({ data });
});

router.patch('/:id', admin, async (req, res) => {
    const [data] = await db
        .update(departments)
        .set(bodySchema.partial().parse(req.body))
        .where(eq(departments.id, parseId(req.params.id)))
        .returning();
    if (!data) throw new HttpError(404, 'Department not found.');
    res.json({ data });
});

router.delete('/:id', admin, async (req, res) => {
    const id = parseId(req.params.id);

    const data = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(departments).where(eq(departments.id, id)).for('update');
        if (!row) throw new HttpError(404, 'Department not found.');
        if (await tx.$count(subjects, eq(subjects.departmentId, id))) {
            throw new HttpError(409, 'Move or delete this department\'s subjects first.');
        }
        await tx.delete(departments).where(eq(departments.id, id));
        return row;
    });

    res.json({ data });
});

export default router;
