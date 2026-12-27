import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { db } from '../db';
import type { Tx } from './class-access';
import { allowedExtensions, cleanFileName, fileTypeOf } from './file-types';
import { HttpError } from './http';
import { openStoredFile, removeStoredFiles, storeFile } from './storage';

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

type StoredFile = { name: string; size: number; storageKey: string };

/** Stores an upload, then runs `save` to record it. If that fails, the file is removed again. */
export const saveUpload = async <T>(req: Request<any>, save: (tx: Tx, file: StoredFile) => Promise<T>): Promise<T> => {
    const { name, data } = readFile(req, allowedExtensions);
    const storageKey = await storeFile(data);
    try {
        return await db.transaction((tx) => save(tx, { name, size: data.length, storageKey }));
    } catch (e) {
        await removeStoredFiles([storageKey]);
        throw e;
    }
};

const encodeRfc5987 = (value: string) =>
    encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Sends a stored file. Check that the person may open it first. */
export const sendFile = async (res: Response, file: StoredFile) => {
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
};
