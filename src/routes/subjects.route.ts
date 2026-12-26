import { and, count, desc, eq, getTableColumns, ilike, or } from "drizzle-orm";
import express from "express";
import { z } from "zod";
import { classes, departments, subjects } from "../db/schema";
import { db } from "../db";
import { contains, HttpError, paginate, paginationSchema, parseId, searchSchema } from "../lib/http";
import { requireRole } from "../middleware/auth";

const router = express.Router();
const admin = requireRole("admin");

const idSchema = z.number().int().positive().max(2_147_483_647);
const listQuery = paginationSchema.extend({
  search: searchSchema,
  departmentId: z.coerce.number().pipe(idSchema).optional(),
});
const bodySchema = z.object({
  departmentId: idSchema,
  name: z.string().trim().min(2).max(255),
  code: z.string().trim().min(2).max(50).toUpperCase(),
  description: z.string().trim().max(255).nullish(),
});

const selectSubjects = () =>
  db
    .select({ ...getTableColumns(subjects), department: getTableColumns(departments) })
    .from(subjects)
    .innerJoin(departments, eq(subjects.departmentId, departments.id));

router.get("/", async (req, res) => {
  const { page, limit, search, departmentId } = listQuery.parse(req.query);

  const where = and(
    search
      ? or(ilike(subjects.name, contains(search)), ilike(subjects.code, contains(search)))
      : undefined,
    departmentId ? eq(subjects.departmentId, departmentId) : undefined
  );

  const [totals, data] = await Promise.all([
    db.select({ total: count() }).from(subjects).where(where),
    selectSubjects()
      .where(where)
      .orderBy(desc(subjects.createdAt), desc(subjects.id))
      .limit(limit)
      .offset((page - 1) * limit),
  ]);

  res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

router.get("/:id", async (req, res) => {
  const [data] = await selectSubjects().where(eq(subjects.id, parseId(req.params.id)));
  if (!data) throw new HttpError(404, "Subject not found.");
  res.json({ data });
});

const requireDepartment = async (id: number) => {
  const found = await db.$count(departments, eq(departments.id, id));
  if (!found) throw new HttpError(400, "departmentId: That department does not exist.");
};

router.post("/", admin, async (req, res) => {
  const body = bodySchema.parse(req.body);
  await requireDepartment(body.departmentId);
  const [data] = await db.insert(subjects).values(body).returning();
  res.status(201).json({ data });
});

router.patch("/:id", admin, async (req, res) => {
  const body = bodySchema.partial().parse(req.body);
  if (body.departmentId) await requireDepartment(body.departmentId);
  const [data] = await db
    .update(subjects)
    .set(body)
    .where(eq(subjects.id, parseId(req.params.id)))
    .returning();
  if (!data) throw new HttpError(404, "Subject not found.");
  res.json({ data });
});

router.delete("/:id", admin, async (req, res) => {
  const id = parseId(req.params.id);

  const data = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(subjects).where(eq(subjects.id, id)).for("update");
    if (!row) throw new HttpError(404, "Subject not found.");
    // The database would delete the classes along with it, enrollments included.
    if (await tx.$count(classes, eq(classes.subjectId, id))) {
      throw new HttpError(409, "Move or delete this subject's classes first.");
    }
    await tx.delete(subjects).where(eq(subjects.id, id));
    return row;
  });

  res.json({ data });
});

export default router;
