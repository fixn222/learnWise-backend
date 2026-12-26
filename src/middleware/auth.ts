import type { NextFunction, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { auth } from '../lib/auth';
import { HttpError } from '../lib/http';

/** Sets req.user when the request carries a valid session. */
export const loadUser = async (req: Request, _res: Response, next: NextFunction) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });

    if (session) {
        const { id, name, email, role } = session.user;
        req.user = { id, name, email, role: role as UserRole };
    }

    next();
};

/** Requires a signed-in user and, when roles are given, one of those roles. */
export const requireRole = (...roles: UserRole[]) =>
    (req: Request, _res: Response, next: NextFunction) => {
        if (!req.user) throw new HttpError(401, 'Please sign in to continue.');

        if (roles.length > 0 && !roles.includes(req.user.role)) {
            throw new HttpError(403, "You don't have permission to do that.");
        }

        next();
    };
