import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { UTApi, UTFile } from 'uploadthing/server';
import { env } from '../config/env';
import { HttpError } from './http';

type Storage = {
    /** Returns the id to open and remove it with. */
    save: (data: Buffer) => Promise<string>;
    open: (id: string) => Promise<Readable>;
    remove: (id: string) => Promise<void>;
};

const UPLOADS = path.resolve(env.isTest ? 'uploads/test' : 'uploads');

const local: Storage = {
    save: async (data) => {
        const id = randomUUID();
        await mkdir(UPLOADS, { recursive: true });
        await writeFile(path.join(UPLOADS, id), data, { flag: 'wx' });
        return id;
    },
    open: async (id) => {
        const file = path.join(UPLOADS, id);
        await access(file);
        return createReadStream(file);
    },
    remove: async (id) => rm(path.join(UPLOADS, id), { force: true }),
};

const utapi = env.UPLOADTHING_TOKEN ? new UTApi({ token: env.UPLOADTHING_TOKEN, logLevel: 'Error' }) : undefined;

const requireUploadThing = () => {
    if (!utapi) throw new HttpError(503, "File storage isn't set up. Ask an admin to add UPLOADTHING_TOKEN.");
    return utapi;
};

const sendToUploadThing = async (name: string, data: Buffer, type: string) => {
    const file = new UTFile([new Uint8Array(data)], name, { type });
    const { data: saved, error } = await requireUploadThing().uploadFiles(file);
    if (error) throw new Error(`UploadThing upload failed: ${error.message}`);
    return saved;
};

// Private files need a paid UploadThing plan. On the free plan anyone with a file's address can
// open it, so that address must never leave this server: files are always sent through our API.
// They're also stored without their real name or type.
const uploadthing: Storage = {
    save: async (data) => (await sendToUploadThing(randomUUID(), data, 'application/octet-stream')).key,
    open: async (key) => {
        const { ufsUrl } = await requireUploadThing().generateSignedURL(key, { expiresIn: 60 });
        const res = await fetch(ufsUrl, { signal: AbortSignal.timeout(30_000) });
        // Don't include the address in the error, because errors are logged.
        if (!res.ok || !res.body) throw new Error(`UploadThing download failed: ${res.status}`);
        return Readable.fromWeb(res.body);
    },
    remove: async (key) => {
        const { success } = await requireUploadThing().deleteFiles(key);
        if (!success) throw new Error(`UploadThing did not delete ${key}`);
    },
};

/** Stores an image anyone may see, and returns its public address. */
export const storePublicImage = async (data: Buffer, extension: string, type: string): Promise<string> =>
    (await sendToUploadThing(`${randomUUID()}${extension}`, data, type)).ufsUrl;

const storages: Record<string, Storage> = { local, uploadthing };

/** Keys start with where the file is, so files saved before UploadThing was set up still open. */
const locate = (key: string) => {
    const [name = '', id = ''] = key.split(':');
    const storage = storages[name];
    if (!storage) throw new Error(`Unknown storage "${name}"`);
    return { storage, id };
};

export const storeFile = async (data: Buffer): Promise<string> => {
    // Files on a production server's own disk could disappear with the next deploy.
    if (utapi || env.isProduction) return `uploadthing:${await uploadthing.save(data)}`;
    return `local:${await local.save(data)}`;
};

export const openStoredFile = async (key: string): Promise<Readable> => {
    const { storage, id } = locate(key);
    return storage.open(id);
};

/** Called after the database rows are gone. A failure only leaves an unused file behind. */
export const removeStoredFiles = async (keys: string[]) => {
    const results = await Promise.allSettled(
        keys.map(async (key) => {
            const { storage, id } = locate(key);
            await storage.remove(id);
        })
    );
    for (const result of results) {
        if (result.status === 'rejected') console.error('Could not remove a stored file:', result.reason);
    }
};
