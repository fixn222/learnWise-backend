import type { NextFunction, Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { ZodError } from 'zod';
import { HttpError, pgErrorCode } from '../lib/http';

export const notFound = (req: Request) => {
    throw new HttpError(404, `No route for ${req.method} ${req.path}`);
};

const toHttpError = (e: unknown): HttpError => {
    if (e instanceof HttpError) return e;

    if (e instanceof ZodError) {
        const details = e.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
        const summary = details.map((d) => (d.field ? `${d.field}: ${d.message}` : d.message)).join('; ');
        return new HttpError(400, summary, details);
    }

    const code = pgErrorCode(e);
    if (code === '23505') return new HttpError(409, 'That already exists.');
    if (code === '23503') return new HttpError(409, 'A related record is missing or still in use.');

    // Postgres can't store the null character, neither in text nor in JSON.
    if (code === '22021' || code === '22P05') return new HttpError(400, "The text contains a character that can't be saved.");

    // Thrown by Drizzle when a PATCH has no fields we know.
    if (e instanceof Error && e.message === 'No values to set') return new HttpError(400, 'There is nothing to change.');

    // Errors from express.json(), such as malformed or oversized bodies.
    const { status, expose, message } = e as { status?: number; expose?: boolean; message?: string };
    if (expose && status) return new HttpError(status, message ?? 'Bad request');

    return new HttpError(500, 'Something went wrong. Please try again.');
};

/** Every error leaves the API as { error, message, details? }. */
// Express recognises error handlers by their four parameters.
export const errorHandler = (e: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(e);

    const { status, message, details } = toHttpError(e);
    if (status >= 500) console.error(`${req.method} ${req.originalUrl} failed:`, e);

    res.status(status).json({ error: STATUS_CODES[status], message, ...(details ? { details } : {}) });
};
