import express from 'express';
import { and, desc, eq, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { certificates, classes, user } from '../db/schema';
import { certificateUrl } from '../lib/certificates';
import { renderCertificate } from '../lib/certificate-pdf';
import { contains, HttpError, paginate, paginationSchema, searchSchema } from '../lib/http';
import { requireRole } from '../middleware/auth';

// Anyone with a certificate's number can check it, so req.user may be missing here.
const router = express.Router();

const findCertificate = async (code: string) => {
    // Refused here, because some characters can't be used in a query at all.
    const wanted = code.toUpperCase();
    const [found] = /^LW(-[A-Z2-9]{4}){3}$/.test(wanted)
        ? await db.select().from(certificates).where(eq(certificates.code, wanted))
        : [];
    if (!found) throw new HttpError(404, 'No certificate has this number. Check it and try again.');
    return found;
};

// Learners get their own, admins everyone's.
router.get('/', requireRole('student', 'admin'), async (req, res) => {
    const { page, limit, search } = paginationSchema.extend({ search: searchSchema }).parse(req.query);
    const isAdmin = req.user!.role === 'admin';
    const where = and(
        isAdmin ? undefined : eq(certificates.studentId, req.user!.id),
        search
            ? or(
                ilike(certificates.learnerName, contains(search)),
                ilike(certificates.courseName, contains(search)),
                ilike(certificates.code, contains(search))
            )
            : undefined
    );
    const [total, data] = await Promise.all([
        db.$count(certificates, where),
        db
            .select({
                id: certificates.code,
                code: certificates.code,
                learnerName: certificates.learnerName,
                courseName: certificates.courseName,
                issuedAt: certificates.issuedAt,
                revokedAt: certificates.revokedAt,
                level: classes.level,
                ...(isAdmin ? { email: user.email } : {}),
            })
            .from(certificates)
            .innerJoin(user, eq(certificates.studentId, user.id))
            .leftJoin(classes, eq(certificates.classId, classes.id))
            .where(where)
            .orderBy(desc(certificates.issuedAt), desc(certificates.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    res.json({ data, pagination: paginate(page, limit, total) });
});

router.get('/:code', async (req, res) => {
    const found = await findCertificate(req.params.code);
    // Search engines shouldn't list people's names.
    res.setHeader('X-Robots-Tag', 'noindex');
    const { code, revokedAt } = found;
    if (revokedAt) {
        res.json({ data: { id: code, code, revokedAt } });
        return;
    }
    const { learnerName, courseName, issuedAt, studentId } = found;
    res.json({
        data: { id: code, code, revokedAt, learnerName, courseName, issuedAt, isMine: studentId === req.user?.id },
    });
});

router.get('/:code/pdf', async (req, res) => {
    const { code, learnerName, courseName, issuedAt, revokedAt } = await findCertificate(req.params.code);
    if (revokedAt) throw new HttpError(410, 'This certificate was cancelled.');
    const pdf = await renderCertificate({ code, learnerName, courseName, issuedAt, url: certificateUrl(code) });
    res.attachment(`LearnWise-${code}.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Robots-Tag', 'noindex');
    // It can be cancelled at any time.
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
});

// Cancel one that was given by mistake, bring it back, or correct a misspelled name.
router.patch('/:code', requireRole('admin'), async (req, res) => {
    const { revoked, learnerName } = z
        .object({ revoked: z.boolean(), learnerName: z.string().trim().min(2).max(100) })
        .partial()
        .refine((body) => Object.keys(body).length > 0, 'Nothing to change')
        .parse(req.body);
    const { id, revokedAt } = await findCertificate(String(req.params.code));
    const [data] = await db
        .update(certificates)
        .set({
            ...(learnerName ? { learnerName } : {}),
            ...(revoked === undefined ? {} : { revokedAt: revoked ? revokedAt ?? new Date() : null }),
        })
        .where(eq(certificates.id, id))
        .returning({ id: certificates.code, learnerName: certificates.learnerName, revokedAt: certificates.revokedAt });
    if (!data) throw new HttpError(404, 'Certificate not found.');
    res.json({ data });
});

export default router;
