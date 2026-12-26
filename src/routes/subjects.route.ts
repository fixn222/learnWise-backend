import { and, count, desc, eq, getTableColumns, ilike, or } from "drizzle-orm";
import express from "express";
import { departments, subjects } from "../db/schema";
import { db } from "../db";
import { contains, paginate, paginationSchema, searchSchema } from "../lib/http";

const router = express.Router();

const listQuery = paginationSchema.extend({ search: searchSchema, department: searchSchema });

router.get("/", async (req, res) => {
  const { page, limit, search, department } = listQuery.parse(req.query);

  const where = and(
    search
      ? or(ilike(subjects.name, contains(search)), ilike(subjects.code, contains(search)))
      : undefined,
    department ? ilike(departments.name, contains(department)) : undefined
  );

  const [totals, data] = await Promise.all([
    // The count needs the join too, because the filter can use the department name
    db
      .select({ total: count() })
      .from(subjects)
      .leftJoin(departments, eq(subjects.departmentId, departments.id))
      .where(where),
    db
      .select({ ...getTableColumns(subjects), department: getTableColumns(departments) })
      .from(subjects)
      .leftJoin(departments, eq(subjects.departmentId, departments.id))
      .where(where)
      .orderBy(desc(subjects.createdAt), desc(subjects.id))
      .limit(limit)
      .offset((page - 1) * limit),
  ]);

  res.json({ data, pagination: paginate(page, limit, totals[0]?.total ?? 0) });
});

export default router;
