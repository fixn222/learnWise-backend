// Needs a disposable Postgres database: TEST_DATABASE_URL=postgresql://... npm test
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Set TEST_DATABASE_URL to a disposable database. DATABASE_URL is never used by tests.');

const ORIGIN = 'http://localhost:5173';
// Set before the app loads, so .env can't override them.
Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: url,
    FRONTEND_URL: ORIGIN,
    BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
    BETTER_AUTH_URL: 'http://localhost:8000',
    // Never send real email from tests.
    RESEND_API_KEY: '',
    SMTP_URL: '',
});

const { default: app } = await import('../src/app');
const { db, pool } = await import('../src/db');
const { classes, departments, subjects, user } = await import('../src/db/schema');
const { migrate } = await import('drizzle-orm/node-postgres/migrator');
const { eq } = await import('drizzle-orm');

let server: Server;
let base: string;
let subjectId: number;

const run = randomUUID().slice(0, 8);
const PASSWORD = 'correct-horse-battery';
const emails: string[] = [];
const realLog = console.log;

const call = async (method: string, path: string, opts: { cookie?: string; body?: unknown } = {}) => {
    // Links in emails use the public URL; send them to the test server instead.
    const res = await fetch(path.startsWith('http') ? path.replace('http://localhost:8000', base) : base + path, {
        method,
        redirect: 'manual',
        headers: {
            origin: ORIGIN,
            ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(opts.cookie ? { cookie: opts.cookie } : {}),
        },
        body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* redirects have no JSON body */ }
    return {
        status: res.status,
        json,
        location: res.headers.get('location'),
        cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '),
    };
};

const lastLink = (to: string, contains: string) => {
    const mail = emails.filter((m) => m.includes(`To: ${to}`) && m.includes(contains)).at(-1);
    const link = mail?.match(/http\S+/)?.[0];
    assert.ok(link, `no "${contains}" email for ${to}`);
    return link;
};

const signUp = async (name: string, extra: object = {}) => {
    const email = `${name}-${run}@example.test`;
    const res = await call('POST', '/api/auth/sign-up/email', { body: { name, email, password: PASSWORD, ...extra } });
    return { email, res };
};

const createUser = async (name: string, role: UserRole) => {
    const { email } = await signUp(name);
    const verified = await call('GET', lastLink(email, 'verify-email'));
    const [row] = await db.update(user).set({ role }).where(eq(user.email, email)).returning();
    return { id: row!.id, email, cookie: verified.cookie };
};

let admin: Awaited<ReturnType<typeof createUser>>;
let teacher: typeof admin;
let student: typeof admin;

before(async () => {
    console.log = (...args: unknown[]) => {
        const line = args.join(' ');
        if (line.includes('[email]')) emails.push(line);
        else realLog(...args);
    };
    await migrate(db, { migrationsFolder: './drizzle' });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const [dept] = await db.insert(departments).values({ code: run, name: `Dept ${run}` }).returning();
    const [subject] = await db
        .insert(subjects)
        .values({ code: `S-${run}`, name: `100% ${run}`, departmentId: dept!.id })
        .returning();
    subjectId = subject!.id;

    [admin, teacher, student] = await Promise.all([
        createUser('admin', 'admin'), createUser('teacher', 'teacher'), createUser('student', 'student'),
    ]);
});

after(async () => {
    console.log = realLog;
    server?.close();
    server?.closeAllConnections();
    await pool.end();
});

const newClass = (over: object = {}) => ({
    name: 'Section A', description: 'A test class', subjectId, capacity: 30, ...over,
});

test('signing up cannot choose a role', async () => {
    const { email } = await signUp('sneaky', { role: 'admin' });
    const [row] = await db.select().from(user).where(eq(user.email, email));
    assert.equal(row?.role, 'student');
});

test('a signed-in student cannot promote themselves', async () => {
    await call('POST', '/api/auth/update-user', { cookie: student.cookie, body: { role: 'admin' } });
    const patch = await call('PATCH', `/api/users/${student.id}`, { cookie: student.cookie, body: { role: 'admin' } });
    assert.equal(patch.status, 403);
    const [row] = await db.select().from(user).where(eq(user.id, student.id));
    assert.equal(row?.role, 'student');
});

test('email must be verified before signing in, and the link returns to the frontend', async () => {
    const { email, res } = await signUp('unverified');
    assert.equal(res.status, 200);
    const body = { email, password: PASSWORD };
    const blocked = await call('POST', '/api/auth/sign-in/email', { body });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, 'EMAIL_NOT_VERIFIED');

    const verified = await call('GET', lastLink(email, 'verify-email'));
    assert.equal(verified.location, `${ORIGIN}/verify-email`);
    assert.equal((await call('GET', '/api/subjects', { cookie: verified.cookie })).status, 200);
    assert.equal((await call('POST', '/api/auth/sign-in/email', { body })).status, 200);
});

test('password reset works once and signs out old sessions', async () => {
    const u = await createUser('forgetful', 'student');
    const asked = await call('POST', '/api/auth/request-password-reset', {
        body: { email: u.email, redirectTo: `${ORIGIN}/reset-password` },
    });
    assert.equal(asked.status, 200);
    const { location } = await call('GET', lastLink(u.email, 'reset-password'));
    assert.ok(location?.startsWith(`${ORIGIN}/reset-password?token=`), String(location));
    const token = new URL(location).searchParams.get('token');

    const body = { newPassword: 'a-brand-new-password', token };
    assert.equal((await call('POST', '/api/auth/reset-password', { body })).status, 200);
    assert.equal((await call('POST', '/api/auth/reset-password', { body })).status, 400);
    assert.equal((await call('GET', '/api/subjects', { cookie: u.cookie })).status, 401);
    const signIn = (password: string) => call('POST', '/api/auth/sign-in/email', { body: { email: u.email, password } });
    assert.equal((await signIn(PASSWORD)).status, 401);
    assert.equal((await signIn('a-brand-new-password')).status, 200);
});

test('permissions per role', async () => {
    const status = async (method: string, path: string, cookie?: string, body?: unknown) =>
        (await call(method, path, { ...(cookie ? { cookie } : {}), body })).status;

    assert.equal(await status('GET', '/api/health'), 200);
    for (const path of ['/api/subjects', '/api/users']) assert.equal(await status('GET', path), 401);
    assert.equal(await status('POST', '/api/classes', undefined, newClass()), 401);
    assert.equal(await status('GET', '/api/users', student.cookie), 403);
    assert.equal(await status('GET', '/api/users', teacher.cookie), 403);
    assert.equal(await status('GET', '/api/users', admin.cookie), 200);
    assert.equal(await status('POST', '/api/classes', student.cookie, newClass()), 403);
});

test('user list filters by role and returns a numeric total', async () => {
    const { json } = await call('GET', `/api/users?role=teacher&search=${run}`, { cookie: admin.cookie });
    assert.deepEqual(json.data.map((u: any) => u.id), [teacher.id]);
    assert.strictEqual(json.pagination.total, 1);
    assert.equal((await call('GET', '/api/users?role=boss', { cookie: admin.cookie })).status, 400);
});

test('subject search treats % as text and survives odd paging', async () => {
    const get = (q: string) => call('GET', `/api/subjects?${q}`, { cookie: student.cookie });
    assert.equal((await get(`search=${encodeURIComponent(`100% ${run}`)}`)).json.data[0].department.code, run);
    assert.equal((await get(`search=${encodeURIComponent(`%${run}`)}`)).json.data.length, 0);
    const odd = await get('page=-3&limit=abc');
    assert.equal(odd.status, 200);
    assert.deepEqual([odd.json.pagination.page, odd.json.pagination.limit], [1, 10]);
    assert.equal((await get('limit=5000')).json.pagination.limit, 100);
});

test('classes keep their schedules and ignore protected fields', async () => {
    const schedules = [{ day: 'Monday', startTime: '09:00', endTime: '10:30' }];
    const res = await call('POST', '/api/classes', {
        cookie: teacher.cookie,
        body: newClass({ schedules, teacherId: admin.id, inviteCode: 'CHOSEN' }),
    });
    assert.equal(res.status, 201);
    const [row] = await db.select().from(classes).where(eq(classes.id, res.json.data.id));
    assert.deepEqual(row?.schedules, schedules);
    assert.equal(row?.teacherId, teacher.id);
    assert.match(row?.inviteCode ?? '', /^[A-Z2-9]{8}$/);
});

test('invalid classes are rejected with a readable message', async () => {
    const post = (over: object) => call('POST', '/api/classes', { cookie: admin.cookie, body: newClass({ teacherId: teacher.id, ...over }) });
    assert.equal((await post({})).status, 201);
    for (const [over, field] of [
        [{ teacherId: student.id }, 'teacherId'],
        [{ teacherId: undefined }, 'teacherId'],
        [{ subjectId: 2147483647 }, 'subjectId'],
        [{ capacity: 0 }, 'capacity'],
        [{ bannerUrl: 'javascript:alert(1)' }, 'bannerUrl'],
        [{ schedules: [{ day: 'Monday', startTime: '11:00', endTime: '10:00' }] }, 'schedules'],
    ] as const) {
        const res = await post(over);
        assert.equal(res.status, 400, field);
        assert.ok(res.json.message.startsWith(field), res.json.message);
    }
    const malformed = await call('POST', '/api/classes', { cookie: admin.cookie, body: '{oops' });
    assert.equal(malformed.status, 400);
    assert.equal((await call('GET', '/api/nope', { cookie: admin.cookie })).status, 404);
});

test('admins change roles, with safeguards', async () => {
    const patch = (id: string, role: string) => call('PATCH', `/api/users/${id}`, { cookie: admin.cookie, body: { role } });
    const u = await createUser('promoted', 'student');
    assert.equal((await patch(u.id, 'teacher')).status, 200);
    // Takes effect on the existing session, with no new sign-in.
    assert.equal((await call('POST', '/api/classes', { cookie: u.cookie, body: newClass() })).status, 201);
    assert.equal((await patch(u.id, 'student')).status, 409);
    assert.equal((await patch(admin.id, 'student')).status, 409);
    assert.equal((await patch('missing', 'teacher')).status, 404);
    assert.equal((await patch(u.id, 'boss')).status, 400);
});

// ---- Phase 2 ----

const api = (cookie: string) => ({
    get: (path: string) => call('GET', path, { cookie }),
    post: (path: string, body: object = {}) => call('POST', path, { cookie, body }),
    patch: (path: string, body: object) => call('PATCH', path, { cookie, body }),
    del: (path: string) => call('DELETE', path, { cookie }),
});

const makeClass = async (over: object = {}) => {
    const res = await api(admin.cookie).post('/api/classes', newClass({ teacherId: teacher.id, ...over }));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.data as { id: number; inviteCode: string };
};

test('departments and subjects: admin manages, others read', async () => {
    const a = api(admin.cookie);
    const s = api(student.cookie);
    const dept = (await a.post('/api/departments', { name: 'Biology', code: `bio-${run}` })).json.data;
    assert.equal(dept.code, `BIO-${run}`.toUpperCase());
    assert.equal((await a.post('/api/departments', { name: 'Copy', code: `BIO-${run}` })).status, 409);

    const subject = (await a.post('/api/subjects', { name: 'Cells', code: `c-${run}`, departmentId: dept.id })).json.data;
    assert.equal((await a.post('/api/subjects', { name: 'X1', code: `x-${run}`, departmentId: 2147483647 })).status, 400);

    // A partial update leaves other fields alone.
    assert.equal((await a.patch(`/api/subjects/${subject.id}`, { description: 'Tiny' })).json.data.name, 'Cells');
    assert.equal((await s.get(`/api/subjects/${subject.id}`)).json.data.department.name, 'Biology');
    const listed = await s.get(`/api/subjects?departmentId=${dept.id}`);
    assert.deepEqual(listed.json.data.map((x: any) => x.id), [subject.id]);
    const found = await s.get(`/api/departments?search=${encodeURIComponent(dept.code)}`);
    assert.strictEqual(found.json.data[0].subjectCount, 1);

    for (const cookie of [student.cookie, teacher.cookie]) {
        assert.equal((await api(cookie).post('/api/departments', { name: 'No', code: 'NO' })).status, 403);
        assert.equal((await api(cookie).patch(`/api/subjects/${subject.id}`, { name: 'No' })).status, 403);
        assert.equal((await api(cookie).del(`/api/subjects/${subject.id}`)).status, 403);
    }

    const cls = await makeClass({ subjectId: subject.id });
    assert.equal((await a.del(`/api/departments/${dept.id}`)).status, 409);
    assert.equal((await a.del(`/api/subjects/${subject.id}`)).status, 409);
    for (const path of [`classes/${cls.id}`, `subjects/${subject.id}`, `departments/${dept.id}`]) {
        assert.equal((await a.del(`/api/${path}`)).status, 200, path);
        assert.equal((await a.get(`/api/${path}`)).status, 404, path);
    }
    assert.equal((await a.get('/api/departments/abc')).status, 404);
});

test('classes are only visible to their own people', async () => {
    const cls = await makeClass();
    const other = await createUser('otherteacher', 'teacher');
    const path = `/api/classes/${cls.id}`;
    const ids = async (cookie: string) =>
        (await api(cookie).get('/api/classes?limit=100')).json.data.map((c: any) => c.id);

    for (const outsider of [other, student]) {
        assert.equal((await api(outsider.cookie).get(path)).status, 404);
        assert.ok(!(await ids(outsider.cookie)).includes(cls.id));
    }
    assert.equal((await api(other.cookie).patch(path, { name: 'Stolen' })).status, 404);
    assert.equal((await api(other.cookie).post(`${path}/invite-code`)).status, 404);
    assert.equal((await api(other.cookie).get(`${path}/students`)).status, 404);
    assert.equal((await api(other.cookie).del(`${path}/students/${student.id}`)).status, 404);

    assert.ok((await ids(teacher.cookie)).includes(cls.id));
    assert.equal((await api(teacher.cookie).get(path)).json.data.inviteCode, cls.inviteCode);
    assert.equal((await api(teacher.cookie).del(path)).status, 403);
});

test('students join by code, then see the class without its code', async () => {
    const cls = await makeClass();
    const s = api(student.cookie);
    const path = `/api/classes/${cls.id}`;

    assert.equal((await s.post('/api/classes/join', { inviteCode: 'WRONG' })).status, 404);
    assert.equal((await api(teacher.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode })).status, 403);
    assert.equal((await s.post('/api/classes/join', { inviteCode: ` ${cls.inviteCode.toLowerCase()} ` })).status, 201);
    assert.equal((await s.post('/api/classes/join', { inviteCode: cls.inviteCode })).status, 409);

    const seen = (await s.get(path)).json.data;
    assert.strictEqual(seen.studentCount, 1);
    assert.equal(seen.teacher.id, teacher.id);
    assert.ok(!('inviteCode' in seen));
    assert.ok(!('email' in seen.teacher));
    assert.ok(!('inviteCode' in (await s.get('/api/classes')).json.data[0]));

    assert.equal((await s.patch(path, { name: 'Mine' })).status, 403);
    assert.equal((await s.get(`${path}/students`)).status, 403);
    const roster = await api(teacher.cookie).get(`${path}/students`);
    assert.deepEqual(roster.json.data.map((x: any) => x.email), [student.email]);

    // Leaving is allowed for yourself only.
    assert.equal((await s.del(`${path}/students/${admin.id}`)).status, 403);
    assert.equal((await s.del(`${path}/students/${student.id}`)).status, 200);
    assert.equal((await s.get(path)).status, 404);
});

test('capacity holds when students join at the same time', async () => {
    const cls = await makeClass({ capacity: 2 });
    const students = await Promise.all([1, 2, 3, 4, 5].map((n) => createUser(`racer${n}`, 'student')));
    const results = await Promise.all(
        students.map((s) => api(s.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode }))
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 409, 409, 409]);
    const t = api(teacher.cookie);
    assert.equal((await t.patch(`/api/classes/${cls.id}`, { capacity: 1 })).status, 409);
    assert.equal((await t.patch(`/api/classes/${cls.id}`, { capacity: 3 })).status, 200);

    const joined = students[results.findIndex((r) => r.status === 201)]!;
    assert.equal((await api(admin.cookie).patch(`/api/users/${joined.id}`, { role: 'teacher' })).status, 409);
    assert.equal((await t.del(`/api/classes/${cls.id}/students/${joined.id}`)).status, 200);
    assert.equal((await t.del(`/api/classes/${cls.id}/students/${joined.id}`)).status, 404);
});

test('closed classes and replaced codes refuse students', async () => {
    const cls = await makeClass({ schedules: [{ day: 'Friday', startTime: '08:00', endTime: '09:00' }] });
    const t = api(teacher.cookie);
    const join = (inviteCode: string) => api(student.cookie).post('/api/classes/join', { inviteCode });

    const archived = await t.patch(`/api/classes/${cls.id}`, { status: 'archived', teacherId: admin.id });
    assert.equal(archived.json.data.schedules.length, 1);
    assert.equal(archived.json.data.teacherId, teacher.id);
    assert.equal((await join(cls.inviteCode)).status, 409);

    // Changing something else must not reopen the class.
    assert.equal((await t.patch(`/api/classes/${cls.id}`, { name: 'Renamed' })).json.data.status, 'archived');
    await t.patch(`/api/classes/${cls.id}`, { status: 'active' });
    const fresh = (await t.post(`/api/classes/${cls.id}/invite-code`)).json.data.inviteCode;
    assert.equal((await join(cls.inviteCode)).status, 404);
    assert.equal((await join(fresh)).status, 201);
});

test('invited users choose a password and can then sign in', async () => {
    const a = api(admin.cookie);
    const email = `invited-${run}@example.test`;
    const invited = await a.post('/api/users', { name: 'Ivy Invited', email: email.toUpperCase(), role: 'teacher' });
    assert.equal(invited.status, 201);
    assert.equal(invited.json.data.role, 'teacher');
    assert.equal((await a.post('/api/users', { name: 'Again', email, role: 'student' })).status, 409);
    assert.equal((await api(teacher.cookie).post('/api/users', { name: 'No', email: 'n@example.test', role: 'admin' })).status, 403);

    // The email is sent in the background.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(emails.some((m) => m.includes(`To: ${email}`) && m.includes('invited to LearnWise')));
    const { location } = await call('GET', lastLink(email, 'reset-password'));
    const token = new URL(location!).searchParams.get('token');
    await call('POST', '/api/auth/reset-password', { body: { newPassword: PASSWORD, token } });
    const signedIn = await call('POST', '/api/auth/sign-in/email', { body: { email, password: PASSWORD } });
    assert.equal(signedIn.status, 200);
});

test('users: rename, delete, and what blocks deleting', async () => {
    const a = api(admin.cookie);
    const u = await createUser('leaver', 'student');
    assert.equal((await a.patch(`/api/users/${admin.id}`, { name: 'Head Admin', role: 'admin' })).status, 200);
    assert.equal((await a.patch(`/api/users/${u.id}`, { name: 'New Name' })).json.data.role, 'student');
    const cls = await makeClass();
    await api(u.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });

    assert.equal((await a.del(`/api/users/${admin.id}`)).status, 409);
    assert.equal((await a.del(`/api/users/${teacher.id}`)).status, 409);
    assert.equal((await a.del(`/api/users/${u.id}`)).status, 200);
    assert.equal((await api(u.cookie).get('/api/subjects')).status, 401);
    assert.strictEqual((await a.get(`/api/classes/${cls.id}`)).json.data.studentCount, 0);
});
