import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://unused',
    FRONTEND_URL: 'http://localhost:5173',
    BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
    RESEND_API_KEY: 'test-key',
    EMAIL_FROM: '',
});

const { sendLinkEmail } = await import('../src/lib/email');

const email = {
    to: 'someone@example.test',
    subject: 'Verify',
    intro: 'Hi <img src=x>',
    action: 'Go',
    url: 'http://localhost:8000/verify?a=1&b=2',
};

test('sends through Resend with user text escaped', async (t) => {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: '1' }));
    await sendLinkEmail(email);

    const [url, init] = mock.mock.calls[0]!.arguments as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-key');
    assert.equal(body.to, email.to);
    assert.match(body.from, /onboarding@resend\.dev/);
    assert.ok(body.text.includes(email.url));
    assert.ok(!body.html.includes('<img'));
});

test('a list is included in both versions of the email, escaped', async (t) => {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: '1' }));
    await sendLinkEmail({ ...email, items: ['Graded: <Essay>', 'Two'], footer: 'Turn it off' });
    const body = JSON.parse(String((mock.mock.calls[0]!.arguments as unknown as [string, RequestInit])[1].body));
    assert.match(body.html, /<li>Graded: &#60;Essay&#62;<\/li><li>Two<\/li>/);
    assert.ok(body.text.includes('- Graded: <Essay>\n- Two') && body.text.endsWith('Turn it off'));
});


test('reports why Resend refused', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'Verify a domain' }, { status: 403 }));
    await assert.rejects(sendLinkEmail(email), /403.*Verify a domain/);
});

test('the school time zone must be a name, because Postgres reads offsets the other way round', async () => {
    const load = (SCHOOL_TIME_ZONE: string) => promisify(execFile)(
        process.execPath, ['--import', 'tsx', 'src/config/env.ts'], { env: { ...process.env, SCHOOL_TIME_ZONE } }
    );
    await Promise.all([
        load('Asia/Kolkata'),
        assert.rejects(load('+05:30'), /SCHOOL_TIME_ZONE: must be a time zone name/),
        assert.rejects(load('Nowhere/Land'), /SCHOOL_TIME_ZONE: must be a time zone name/),
    ]);
});
