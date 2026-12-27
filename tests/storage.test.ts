// Runs the real UploadThing SDK against a small stand-in for their servers.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';

const API_KEY = 'sk_live_test';
const files = new Map<string, { name: string; type: string; data: Buffer }>();

/** The signature covers the whole address before it, so it must be the last parameter. */
const isSigned = (url: string) => {
    const [signed, signature] = url.split(/[?&]signature=/);
    const expected = createHmac('sha256', API_KEY).update(signed!).digest('hex');
    return decodeURIComponent(signature ?? '') === `hmac-sha256=${expected}`
        && Number(new URL(signed!).searchParams.get('expires')) > Date.now();
};

const server = createServer(async (req, res) => {
    const url = `http://${req.headers.host}${req.url}`;
    const key = new URL(url).pathname.split('/').at(-1)!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const json = (status: number, value: object) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

    if (req.method === 'PUT' && isSigned(url)) {
        const form = await new Response(body, { headers: { 'content-type': req.headers['content-type']! } }).formData();
        const file = form.get('file') as File;
        files.set(key, { name: new URL(url).searchParams.get('x-ut-file-name')!, type: file.type, data: Buffer.from(await file.arrayBuffer()) });
        const address = `https://app.ufs.sh/f/${key}`;
        return json(200, { url: address, appUrl: address, ufsUrl: address, fileHash: 'x' });
    }
    if (req.method === 'GET' && isSigned(url)) {
        const file = files.get(key);
        return file ? res.end(file.data) : json(404, {});
    }
    if (req.url === '/v6/deleteFiles' && req.headers['x-uploadthing-api-key'] === API_KEY) {
        const { fileKeys } = JSON.parse(body.toString()) as { fileKeys: string[] };
        return json(200, { success: true, deletedCount: fileKeys.filter((k) => files.delete(k)).length });
    }
    return json(403, {});
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
after(() => server.close());
const host = `localhost:${(server.address() as AddressInfo).port}`;

Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://unused',
    FRONTEND_URL: 'http://localhost:5173',
    BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
    UPLOADTHING_TOKEN: Buffer.from(JSON.stringify({ apiKey: API_KEY, appId: 'app', regions: ['sea1'] })).toString('base64'),
    UPLOADTHING_API_URL: `http://${host}`,
    UPLOADTHING_INGEST_URL: `http://${host}`,
    UPLOADTHING_UFS_HOST: host,
    UPLOADTHING_UFS_APP_ID_LOCATION: 'path',
});
const { openStoredFile, removeStoredFiles, storeFile, storePublicImage } = await import('../src/lib/storage');

const read = async (key: string) => Buffer.concat(await (await openStoredFile(key)).toArray());

test('lesson files go to UploadThing, come back unchanged, and can be deleted', async () => {
    const data = Buffer.from('%PDF-1.4 \0\xff', 'latin1');
    const key = await storeFile(data);
    assert.match(key, /^uploadthing:/);
    assert.deepEqual(await read(key), data);
    // Anyone could see these if the address leaked, so they give nothing away.
    const [saved] = [...files.values()];
    assert.match(saved!.name, /^[0-9a-f-]{36}$/);
    assert.equal(saved!.type, 'application/octet-stream');

    await removeStoredFiles([key]);
    assert.equal(files.size, 0);
    // The address isn't in the error, because errors are logged.
    await assert.rejects(openStoredFile(key), (e: Error) => /404/.test(e.message) && !e.message.includes('http'));
});

test('several uploads at once stay separate', async () => {
    const contents = Array.from({ length: 20 }, (_, i) => Buffer.from(`file ${i}`));
    const keys = await Promise.all(contents.map(storeFile));
    assert.equal(new Set(keys).size, 20);
    assert.deepEqual(await Promise.all(keys.map(read)), contents);
});

test('banners get a public address', async () => {
    const url = await storePublicImage(Buffer.from('png'), '.png', 'image/png');
    assert.match(url, /^https:\/\/app\.ufs\.sh\/f\//);
    assert.equal(files.get(url.split('/').at(-1)!)!.type, 'image/png');
});
