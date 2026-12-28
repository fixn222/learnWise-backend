import assert from 'node:assert/strict';
import { test } from 'node:test';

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
