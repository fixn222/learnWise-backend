import { z } from 'zod';

/** An error whose message is safe to show to the client. */
export class HttpError extends Error {
    constructor(public status: number, message: string, public details?: unknown) {
        super(message);
    }
}

export const paginationSchema = z.object({
    page: z.coerce.number().int().min(1).max(1_000_000).catch(1),
    limit: z.coerce.number().int().min(1).catch(10).transform((n) => Math.min(n, 100)),
});

export const searchSchema = z.string().trim().max(100).optional();

export const paginate = (page: number, limit: number, total: number) => ({
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
});

/** Pattern for ILIKE that treats % and _ typed by the user as plain characters. */
export const contains = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;

/** Postgres error code, looking through the wrapper Drizzle adds. */
export const pgErrorCode = (e: unknown): string | undefined => {
    const cause = e instanceof Error && e.cause ? e.cause : e;
    return (cause as { code?: string } | undefined)?.code;
};

/** Parses a numeric :id, treating anything else as not found. */
export const parseId = (value: unknown): number => {
    const parsed = z.coerce.number().int().positive().max(2_147_483_647).safeParse(value);
    if (!parsed.success) throw new HttpError(404, 'Not found.');
    return parsed.data;
};

/** Checks that `ids` is exactly the current items in a new order, e.g. nothing added meanwhile. */
export const requireSameItems = (current: { id: number }[], ids: number[]) => {
    const wanted = new Set(ids);
    if (ids.length !== current.length || wanted.size !== ids.length || !current.every((row) => wanted.has(row.id))) {
        throw new HttpError(409, 'The list has changed. Reload the page and try again.');
    }
};

/** The body of a "save this order" request. */
export const orderSchema = z.object({ ids: z.array(z.number().int().positive()).max(1000) });
