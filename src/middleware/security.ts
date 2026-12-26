import type { Request, Response, NextFunction } from "express";
import { env } from "../config/env";
import { guestClient, userClients } from "../config/arcjet";
import { HttpError } from "../lib/http";

const securityMiddleware = async (req: Request, _res: Response, next: NextFunction) => {
    if (env.isTest) return next();

    let decision;
    try {
        decision = req.user
            ? await userClients[req.user.role].protect(req, { userId: req.user.id })
            : await guestClient.protect(req);
    } catch (e) {
        // An Arcjet outage shouldn't take the site down: permissions are enforced separately.
        console.error('Arcjet middleware error:', e);
        return next();
    }

    if (decision.isDenied()) {
        if (decision.reason.isRateLimit()) {
            throw new HttpError(429, 'Too many requests. Please wait a minute and try again.');
        }
        if (decision.reason.isBot()) throw new HttpError(403, 'Automated requests are not allowed.');
        throw new HttpError(403, 'Request blocked by security policy.');
    }

    next();
};

export default securityMiddleware;
