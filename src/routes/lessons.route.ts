import express, { type NextFunction, type Request, type Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { and, asc, eq, max } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { classes, lessonFiles, lessonProgress, lessons, lessonStatusEnum, modules } from '../db/schema';
import { lockClass, visibleTo } from '../lib/class-access';
import { allowedExtensions, fileTypeOf, MAX_FILE_BYTES } from '../lib/file-types';
import { HttpError, parseId } from '../lib/http';
import { cleanLessonHtml, parseVideoUrl } from '../lib/lesson-content';
import { filesInLesson, filesInModule, findLesson, lockLesson, lockModule } from '../lib/lessons';
import { openStoredFile, removeStoredFiles, storeFile } from '../lib/storage';
import { readFile, receiveFile } from '../lib/uploads';
import { requireRole } from '../middleware/auth';

const router = express.Router();
const staff = requireRole('admin', 'teacher');
const student = requireRole('student');

const MAX_FILES_PER_LESSON = 20;

const title = z.string().trim().min(2).max(255);
const titleSchema = z.object({ title });
const orderSchema = z.object({ ids: z.array(z.number().int().positive()).max(1000) });

const lessonSchema = z
    .object({
        title,
        content: z.string().max(200_000).transform(cleanLessonHtml),
        videoUrl: z
            .string()
            .trim()
            .nullable()
            .transform((value, ctx) => {
                if (!value) return null;
                const video = parseVideoUrl(value);
                if (!video) ctx.addIssue({ code: 'custom', message: 'Use a link to a YouTube or Vimeo video' });
                return video?.url ?? null;
            }),
        links: z
            .array(z.object({ title: z.string().trim().min(1).max(200), url: z.url({ protocol: /^https?$/ }).max(2000) }))
            .max(20),
        status: z.enum(lessonStatusEnum.enumValues),
    })
    .partial();

const fileColumns = { id: lessonFiles.id, name: lessonFiles.name, size: lessonFiles.size };

/** Checks that `ids` is exactly the current items in a new order, e.g. nothing added meanwhile. */
const requireSameItems = (current: { id: number }[], ids: number[]) => {
    const wanted = new Set(ids);
    if (ids.length !== current.length || wanted.size !== ids.length || !current.every((row) => wanted.has(row.id))) {
        throw new HttpError(409, 'The list has changed. Reload the page and try again.');
    }
};

// ---- Modules ----

// Everything needed to show a class's lessons. Lesson text is left out to keep it small.
router.get('/classes/:id/content', async (req, res) => {
    const classId = parseId(req.params.id);
    const currentUser = req.user!;
    const isStudent = currentUser.role === 'student';

    const [found] = await db
        .select({ id: classes.id })
        .from(classes)
        .where(and(eq(classes.id, classId), visibleTo(currentUser)));
    if (!found) throw new HttpError(404, 'Class not found.');

    const [moduleRows, lessonRows, progressRows] = await Promise.all([
        db
            .select({ id: modules.id, title: modules.title })
            .from(modules)
            .where(eq(modules.classId, classId))
            .orderBy(asc(modules.position), asc(modules.id)),
        db
            .select({ id: lessons.id, moduleId: lessons.moduleId, title: lessons.title, status: lessons.status })
            .from(lessons)
            .innerJoin(modules, eq(lessons.moduleId, modules.id))
            .where(and(eq(modules.classId, classId), isStudent ? eq(lessons.status, 'published') : undefined))
            .orderBy(asc(lessons.position), asc(lessons.id)),
        isStudent
            ? db
                .select({ lessonId: lessonProgress.lessonId })
                .from(lessonProgress)
                .where(eq(lessonProgress.studentId, currentUser.id))
            : [],
    ]);

    const completed = new Set(progressRows.map((row) => row.lessonId));
    const data = moduleRows
        .map((module) => ({
            ...module,
            lessons: lessonRows
                .filter((lesson) => lesson.moduleId === module.id)
                .map(({ moduleId, ...lesson }) => (isStudent ? { ...lesson, completed: completed.has(lesson.id) } : lesson)),
        }))
        // Students don't need to see modules that are still being prepared.
        .filter((module) => !isStudent || module.lessons.length > 0);

    res.json({ data: { id: classId, modules: data } });
});

router.post('/classes/:id/modules', staff, async (req, res) => {
    const classId = parseId(req.params.id);
    const body = titleSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockClass(tx, classId, req.user!);
        const [last] = await tx.select({ value: max(modules.position) }).from(modules).where(eq(modules.classId, classId));
        const [row] = await tx
            .insert(modules)
            .values({ ...body, classId, position: (last?.value ?? 0) + 1 })
            .returning();
        return row;
    });

    res.status(201).json({ data });
});

router.put('/classes/:id/modules/order', staff, async (req, res) => {
    const classId = parseId(req.params.id);
    const { ids } = orderSchema.parse(req.body);

    await db.transaction(async (tx) => {
        await lockClass(tx, classId, req.user!);
        requireSameItems(await tx.select({ id: modules.id }).from(modules).where(eq(modules.classId, classId)), ids);
        for (const [index, id] of ids.entries()) {
            await tx.update(modules).set({ position: index + 1 }).where(eq(modules.id, id));
        }
    });

    res.json({ data: { ids } });
});

router.patch('/modules/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = titleSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockModule(tx, id, req.user!);
        const [row] = await tx.update(modules).set(body).where(eq(modules.id, id)).returning();
        return row;
    });

    res.json({ data });
});

router.delete('/modules/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);

    const { data, files } = await db.transaction(async (tx) => {
        const data = await lockModule(tx, id, req.user!);
        const files = await filesInModule(tx, id);
        await tx.delete(modules).where(eq(modules.id, id));
        return { data, files };
    });
    await removeStoredFiles(files);

    res.json({ data });
});

// ---- Lessons ----

router.post('/modules/:id/lessons', staff, async (req, res) => {
    const moduleId = parseId(req.params.id);
    const body = titleSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockModule(tx, moduleId, req.user!);
        const [last] = await tx.select({ value: max(lessons.position) }).from(lessons).where(eq(lessons.moduleId, moduleId));
        const [row] = await tx
            .insert(lessons)
            .values({ ...body, moduleId, position: (last?.value ?? 0) + 1 })
            .returning();
        return row;
    });

    res.status(201).json({ data });
});

router.put('/modules/:id/lessons/order', staff, async (req, res) => {
    const moduleId = parseId(req.params.id);
    const { ids } = orderSchema.parse(req.body);

    await db.transaction(async (tx) => {
        await lockModule(tx, moduleId, req.user!);
        requireSameItems(await tx.select({ id: lessons.id }).from(lessons).where(eq(lessons.moduleId, moduleId)), ids);
        for (const [index, id] of ids.entries()) {
            await tx.update(lessons).set({ position: index + 1 }).where(eq(lessons.id, id));
        }
    });

    res.json({ data: { ids } });
});

router.get('/lessons/:id', async (req, res) => {
    const currentUser = req.user!;
    const { lesson, module, className } = await findLesson(parseId(req.params.id), currentUser);

    const [files, progress] = await Promise.all([
        db.select(fileColumns).from(lessonFiles).where(eq(lessonFiles.lessonId, lesson.id)).orderBy(asc(lessonFiles.id)),
        db.$count(
            lessonProgress,
            and(eq(lessonProgress.lessonId, lesson.id), eq(lessonProgress.studentId, currentUser.id))
        ),
    ]);

    res.json({
        data: {
            ...lesson,
            videoEmbedUrl: lesson.videoUrl ? (parseVideoUrl(lesson.videoUrl)?.embedUrl ?? null) : null,
            files,
            module: { id: module.id, title: module.title },
            class: { id: module.classId, name: className },
            completed: progress > 0,
        },
    });
});

router.patch('/lessons/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);
    const body = lessonSchema.parse(req.body);

    const data = await db.transaction(async (tx) => {
        await lockLesson(tx, id, req.user!);
        const [row] = await tx.update(lessons).set(body).where(eq(lessons.id, id)).returning();
        return row;
    });

    res.json({ data });
});

router.delete('/lessons/:id', staff, async (req, res) => {
    const id = parseId(req.params.id);

    const { data, files } = await db.transaction(async (tx) => {
        const data = await lockLesson(tx, id, req.user!);
        const files = await filesInLesson(tx, id);
        await tx.delete(lessons).where(eq(lessons.id, id));
        return { data, files };
    });
    await removeStoredFiles(files);

    res.json({ data });
});

// ---- Progress ----

router.put('/lessons/:id/completion', student, async (req, res) => {
    const { lesson } = await findLesson(parseId(req.params.id), req.user!);
    await db.insert(lessonProgress).values({ lessonId: lesson.id, studentId: req.user!.id }).onConflictDoNothing();
    res.json({ data: { id: lesson.id, completed: true } });
});

router.delete('/lessons/:id/completion', student, async (req, res) => {
    const { lesson } = await findLesson(parseId(req.params.id), req.user!);
    await db
        .delete(lessonProgress)
        .where(and(eq(lessonProgress.lessonId, lesson.id), eq(lessonProgress.studentId, req.user!.id)));
    res.json({ data: { id: lesson.id, completed: false } });
});

// ---- Files ----

/** Runs before the upload is read, so strangers can't make the server buffer large files. */
const canUpload = async (req: Request<{ id: string }>, _res: Response, next: NextFunction) => {
    await findLesson(parseId(req.params.id), req.user!);
    next();
};

router.post(
    '/lessons/:id/files',
    staff,
    canUpload,
    ...receiveFile(MAX_FILE_BYTES),
    async (req: Request<{ id: string }>, res: Response) => {
        const lessonId = parseId(req.params.id);
        const { name, data } = readFile(req, allowedExtensions);

        const storageKey = await storeFile(data);
        try {
            const saved = await db.transaction(async (tx) => {
                await lockLesson(tx, lessonId, req.user!);
                if ((await tx.$count(lessonFiles, eq(lessonFiles.lessonId, lessonId))) >= MAX_FILES_PER_LESSON) {
                    throw new HttpError(409, `A lesson can have up to ${MAX_FILES_PER_LESSON} files.`);
                }
                const [row] = await tx
                    .insert(lessonFiles)
                    .values({ lessonId, name, size: data.length, storageKey })
                    .returning(fileColumns);
                return row;
            });
            res.status(201).json({ data: saved });
        } catch (e) {
            await removeStoredFiles([storageKey]);
            throw e;
        }
    }
);

const findFile = async (id: number) => {
    const [file] = await db.select().from(lessonFiles).where(eq(lessonFiles.id, id));
    if (!file) throw new HttpError(404, 'File not found.');
    return file;
};

router.get('/files/:id', async (req, res) => {
    const file = await findFile(parseId(req.params.id));
    await findLesson(file.lessonId, req.user!);

    const type = fileTypeOf(file.name);
    const stream = await openStoredFile(file.storageKey);

    if (type?.inline) res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeRfc5987(file.name)}`);
    else res.attachment(file.name);
    res.setHeader('Content-Type', type?.mime ?? 'application/octet-stream');
    res.setHeader('Content-Length', file.size);
    // Never guess the type, and never keep a copy: access can be taken away.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    try {
        await pipeline(stream, res);
    } catch (e) {
        // Closing the tab mid-download is normal.
        if ((e as { code?: string }).code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e;
    }
});

const encodeRfc5987 = (value: string) =>
    encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

router.delete('/files/:id', staff, async (req, res) => {
    const file = await findFile(parseId(req.params.id));

    await db.transaction(async (tx) => {
        await lockLesson(tx, file.lessonId, req.user!);
        await tx.delete(lessonFiles).where(eq(lessonFiles.id, file.id));
    });
    await removeStoredFiles([file.storageKey]);

    res.json({ data: { id: file.id } });
});

export default router;
