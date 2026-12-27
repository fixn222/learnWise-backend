import path from 'node:path';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { cleanFileName, fileTypeOf } from './file-types';
import { HttpError } from './http';

/** Reads an upload. The request body is the file itself; its name comes in a header, URL-encoded. */
export const receiveFile = (maxBytes: number): RequestHandler<any>[] => [
    (req: Request, _res: Response, next: NextFunction) => {
        if (Number(req.headers['content-length']) > maxBytes) {
            throw new HttpError(413, `Files can be up to ${maxBytes / 1024 / 1024} MB.`);
        }
        next();
    },
    express.raw({ type: 'application/octet-stream', limit: maxBytes }),
];

/** Checks the upload's name, type and contents. Use after `receiveFile`. */
export const readFile = (req: Request<any>, extensions: string[]) => {
    const data: unknown = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(400, 'That file is empty.');

    let name: string;
    try {
        name = cleanFileName(decodeURIComponent(req.get('x-file-name') ?? ''));
    } catch {
        throw new HttpError(400, 'That file name is not valid.');
    }

    const extension = path.extname(name).toLowerCase();
    const type = fileTypeOf(name);
    if (!type || !extensions.includes(extension)) {
        throw new HttpError(400, `That file type isn't allowed. Use one of: ${extensions.join(' ')}`);
    }
    if (!type.matches(data)) throw new HttpError(400, "That file's contents don't match its name.");

    return { name, data, extension, mime: type.mime };
};
