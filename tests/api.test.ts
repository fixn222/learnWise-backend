// Needs a disposable Postgres database: TEST_DATABASE_URL=postgresql://... npm test
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { access, rm } from 'node:fs/promises';
import { after, before, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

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
    UPLOADTHING_TOKEN: '',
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
    await rm('uploads/test', { recursive: true, force: true });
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
        [{ teacherId: 'missing' }, 'teacherId'],
        [{ level: 'expert' }, 'level'],
        [{ estimatedHours: 0 }, 'estimatedHours'],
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

// ---- Phase 3 ----

const { cleanLessonHtml, parseVideoUrl } = await import('../src/lib/lesson-content');
const { lessonFiles } = await import('../src/db/schema');

const PDF = Buffer.from('%PDF-1.4\nhello');

const upload = async (cookie: string, lessonId: number, name: string, data: Buffer) => {
    const res = await fetch(`${base}/api/lessons/${lessonId}/files`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) },
        body: new Uint8Array(data),
    });
    return { status: res.status, json: (await res.json()) as any };
};

const makeModule = async (classId: number, title = 'Module') =>
    (await api(teacher.cookie).post(`/api/classes/${classId}/modules`, { title })).json.data.id as number;
const makeLesson = async (moduleId: number, title = 'Lesson', over: object = {}) => {
    const t = api(teacher.cookie);
    const id = (await t.post(`/api/modules/${moduleId}/lessons`, { title })).json.data.id as number;
    if (Object.keys(over).length) assert.equal((await t.patch(`/api/lessons/${id}`, over)).status, 200);
    return id;
};
const published = { status: 'published' };
const stored = async (fileId: number) => {
    const [row] = await db.select().from(lessonFiles).where(eq(lessonFiles.id, fileId));
    return `uploads/test/${row!.storageKey.split(':')[1]}`;
};
const exists = (path: string) => access(path).then(() => true, () => false);

test('lesson text keeps formatting and drops anything that runs code', () => {
    const ok = '<h2>Hi</h2><p><strong>a</strong> <em>b</em></p><ul><li>c</li></ul>';
    assert.equal(cleanLessonHtml(ok), ok);
    const cleaned = cleanLessonHtml(
        '<p onclick="x()">a</p><script>x()</script><img src=x onerror=x()><iframe src="//evil"></iframe>' +
        '<a href="javascript:x()">b</a><a href="&#106;avascript:x()">c</a><svg onload=x()><style>p{}</style>'
    );
    assert.doesNotMatch(cleaned, /script|onclick|onerror|onload|img|iframe|svg|style/i);
    assert.match(cleanLessonHtml('<a href="https://a.test">x</a>'), /rel="noopener noreferrer nofollow"/);
});

test('video links: YouTube and Vimeo only', () => {
    const id = 'dQw4w9WgXcQ';
    for (const url of [
        `https://www.youtube.com/watch?v=${id}&t=10`, `https://youtu.be/${id}?si=x`, `https://m.youtube.com/shorts/${id}`,
        `https://www.youtube.com/embed/${id}`,
    ]) assert.equal(parseVideoUrl(url)?.embedUrl, `https://www.youtube-nocookie.com/embed/${id}`, url);
    assert.equal(parseVideoUrl('https://vimeo.com/123/abc1')?.embedUrl, 'https://player.vimeo.com/video/123?h=abc1');
    // What we store must parse to the same video again.
    for (const url of [`https://youtu.be/${id}`, 'https://player.vimeo.com/video/123?h=abc1']) {
        assert.deepEqual(parseVideoUrl(parseVideoUrl(url)!.url), parseVideoUrl(url));
    }
    for (const url of ['javascript:alert(1)', 'https://evil.test/watch?v=' + id, 'https://youtube.com.evil.test/embed/' + id, 'https://youtu.be/"><script>', 'nope']) {
        assert.equal(parseVideoUrl(url), null, url);
    }
});

test('students only see published lessons in classes they joined', async () => {
    const cls = await makeClass();
    const s = api(student.cookie);
    const mod = await makeModule(cls.id, 'Visible');
    const hidden = await makeModule(cls.id, 'Only drafts');
    const pub = await makeLesson(mod, 'Published', { ...published, content: '<p>x</p><script>1</script>' });
    const draft = await makeLesson(mod, 'Draft');
    await makeLesson(hidden, 'Draft 2');
    const file = (await upload(teacher.cookie, draft, 'secret.pdf', PDF)).json.data;

    assert.equal((await s.get(`/api/classes/${cls.id}/content`)).status, 404);
    assert.equal((await s.get(`/api/lessons/${pub}`)).status, 404);
    assert.equal((await s.patch(`/api/lessons/${pub}`, published)).status, 403);
    await s.post('/api/classes/join', { inviteCode: cls.inviteCode });

    const { modules } = (await s.get(`/api/classes/${cls.id}/content`)).json.data;
    assert.deepEqual(modules.map((m: any) => [m.title, m.lessons.map((l: any) => l.title)]), [['Visible', ['Published']]]);
    const lesson = (await s.get(`/api/lessons/${pub}`)).json.data;
    assert.equal(lesson.content, '<p>x</p>');
    assert.equal(lesson.class.id, cls.id);
    assert.equal((await s.get(`/api/lessons/${draft}`)).status, 404);
    assert.equal((await s.get(`/api/files/${file.id}`)).status, 404);
    assert.equal((await call('PUT', `/api/lessons/${draft}/completion`, { cookie: student.cookie })).status, 404);

    const all = (await api(teacher.cookie).get(`/api/classes/${cls.id}/content`)).json.data.modules;
    assert.deepEqual(all.map((m: any) => m.lessons.length), [2, 1]);

    const rival = await createUser('rival', 'teacher');
    const r = api(rival.cookie);
    assert.equal((await r.get(`/api/lessons/${pub}`)).status, 404);
    assert.equal((await r.patch(`/api/lessons/${pub}`, { title: 'Mine' })).status, 404);
    assert.equal((await r.del(`/api/modules/${mod}`)).status, 404);
    assert.equal((await r.post(`/api/classes/${cls.id}/modules`, { title: 'Mine' })).status, 404);
    assert.equal((await r.post(`/api/modules/${mod}/lessons`, { title: 'Mine' })).status, 404);
    assert.equal((await r.get(`/api/files/${file.id}`)).status, 404);
    assert.equal((await r.del(`/api/files/${file.id}`)).status, 404);
    assert.equal((await upload(rival.cookie, pub, 'a.pdf', PDF)).status, 404);
});

test('modules and lessons can be reordered', async () => {
    const cls = await makeClass();
    const put = (path: string, ids: number[]) => call('PUT', path, { cookie: teacher.cookie, body: { ids } });
    const [a, b] = [await makeModule(cls.id, 'AA'), await makeModule(cls.id, 'BB')];
    const [x, y, z] = [await makeLesson(a, 'XX'), await makeLesson(a, 'YY'), await makeLesson(a, 'ZZ')];
    assert.equal((await put(`/api/classes/${cls.id}/modules/order`, [b, a])).status, 200);
    assert.equal((await put(`/api/modules/${a}/lessons/order`, [z, x, y])).status, 200);
    for (const ids of [[z, x], [z, x, x], [z, x, y, 999999]]) {
        assert.equal((await put(`/api/modules/${a}/lessons/order`, ids)).status, 409);
    }
    const { modules } = (await api(teacher.cookie).get(`/api/classes/${cls.id}/content`)).json.data;
    assert.deepEqual(modules.map((m: any) => m.id), [b, a]);
    assert.deepEqual(modules[1].lessons.map((l: any) => l.id), [z, x, y]);
});

test('progress counts published lessons and shows on class pages', async () => {
    const cls = await makeClass();
    const mod = await makeModule(cls.id);
    const [one] = [await makeLesson(mod, 'One', published), await makeLesson(mod, 'Two', published), await makeLesson(mod, 'Draft')];
    const s = api(student.cookie);
    await s.post('/api/classes/join', { inviteCode: cls.inviteCode });
    const mark = (method: string, cookie = student.cookie) => call(method, `/api/lessons/${one}/completion`, { cookie });
    const counts = async () => {
        const c = (await s.get(`/api/classes/${cls.id}`)).json.data;
        return [c.completedCount, c.lessonCount];
    };

    assert.deepEqual(await counts(), [0, 2]);
    assert.equal((await mark('PUT')).status, 200);
    assert.equal((await mark('PUT')).status, 200);
    assert.equal((await mark('PUT', teacher.cookie)).status, 403);
    assert.deepEqual(await counts(), [1, 2]);
    const listed = (await s.get('/api/classes?limit=100')).json.data.find((c: any) => c.id === cls.id);
    assert.deepEqual([listed.completedCount, listed.lessonCount], [1, 2]);
    assert.strictEqual((await s.get(`/api/lessons/${one}`)).json.data.completed, true);
    const roster = (await api(teacher.cookie).get(`/api/classes/${cls.id}/students`)).json.data;
    assert.strictEqual(roster[0].completedCount, 1);

    await api(teacher.cookie).patch(`/api/lessons/${one}`, { status: 'draft' });
    assert.deepEqual(await counts(), [0, 1]);
    await api(teacher.cookie).patch(`/api/lessons/${one}`, published);
    assert.equal((await mark('DELETE')).status, 200);
    assert.deepEqual(await counts(), [0, 2]);
});

test('files: safe types only, private, and removed with their lesson', async () => {
    const cls = await makeClass();
    const mod = await makeModule(cls.id);
    const lesson = await makeLesson(mod, 'With files', published);
    const up = (name: string, data: Buffer) => upload(teacher.cookie, lesson, name, data);

    for (const [name, data, status] of [
        ['page.html', Buffer.from('<script>'), 400],
        ['logo.svg', Buffer.from('<svg>'), 400],
        ['noextension', PDF, 400],
        ['fake.pdf', Buffer.from('<html>'), 400],
        ['empty.pdf', Buffer.alloc(0), 400],
        ['big.pdf', Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]), 413],
    ] as const) assert.equal((await up(name, data)).status, status, name);
    assert.equal((await upload(student.cookie, lesson, 'a.pdf', PDF)).status, 403);

    const ok = await up('../../Résumé "1".pdf', PDF);
    assert.equal(ok.status, 201);
    assert.equal(ok.json.data.name, 'Résumé "1".pdf');
    const txt = (await up('notes.txt', Buffer.from('hi'))).json.data;

    const get = (id: number, cookie?: string) => fetch(`${base}/api/files/${id}`, { headers: cookie ? { cookie } : {} });
    assert.equal((await get(ok.json.data.id)).status, 401);
    assert.equal((await get(ok.json.data.id, student.cookie)).status, 404);
    await api(student.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const res = await get(ok.json.data.id, student.cookie);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-disposition')!, /^inline; filename\*=UTF-8''R%C3%A9sum%C3%A9%20%221%22\.pdf$/);
    const attached = await get(txt.id, student.cookie);
    assert.match(attached.headers.get('content-disposition')!, /^attachment/);
    await attached.text();

    const [pdfPath, txtPath] = [await stored(ok.json.data.id), await stored(txt.id)];
    assert.ok(await exists(pdfPath));
    assert.equal((await api(teacher.cookie).del(`/api/files/${txt.id}`)).status, 200);
    assert.ok(!(await exists(txtPath)));
    assert.equal((await api(teacher.cookie).del(`/api/lessons/${lesson}`)).status, 200);
    assert.ok(!(await exists(pdfPath)));

    // Deleting a module or a whole class cleans up too.
    for (const remove of [(m: number) => api(teacher.cookie).del(`/api/modules/${m}`), () => api(admin.cookie).del(`/api/classes/${cls.id}`)]) {
        const m = await makeModule(cls.id, 'Temporary');
        const file = (await upload(teacher.cookie, await makeLesson(m), 'a.pdf', PDF)).json.data;
        const path = await stored(file.id);
        assert.ok(await exists(path));
        assert.equal((await remove(m)).status, 200);
        assert.ok(!(await exists(path)));
    }
});

test('lesson details are validated', async () => {
    const lesson = await makeLesson(await makeModule((await makeClass()).id));
    const t = api(teacher.cookie);
    const saved = await t.patch(`/api/lessons/${lesson}`, {
        videoUrl: 'https://youtu.be/dQw4w9WgXcQ', links: [{ title: 'Docs', url: 'https://example.test' }],
    });
    assert.equal(saved.json.data.videoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal((await t.get(`/api/lessons/${lesson}`)).json.data.videoEmbedUrl, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
    assert.equal((await t.patch(`/api/lessons/${lesson}`, { videoUrl: '' })).json.data.videoUrl, null);
    assert.equal((await t.patch(`/api/lessons/${lesson}`, { title: 'Renamed' })).json.data.links.length, 1);
    for (const bad of [{ videoUrl: 'https://evil.test' }, { links: [{ title: 'x', url: 'javascript:alert(1)' }] }, { title: '' }, { status: 'live' }]) {
        assert.equal((await t.patch(`/api/lessons/${lesson}`, bad)).status, 400, JSON.stringify(bad));
    }
});

test('banner uploads: staff only, images only', async () => {
    const send = async (cookie: string, name: string, data: Buffer) => {
        const res = await fetch(`${base}/api/classes/banner`, {
            method: 'POST',
            headers: { cookie, 'content-type': 'application/octet-stream', 'x-file-name': name },
            body: new Uint8Array(data),
        });
        await res.text();
        return res.status;
    };
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
    assert.equal(await send(student.cookie, 'a.png', png), 403);
    assert.equal(await send(teacher.cookie, 'a.pdf', PDF), 400);
    assert.equal(await send(teacher.cookie, 'a.png', PDF), 400);
    assert.equal(await send(teacher.cookie, 'a.png', Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)])), 413);
    // Everything about it is fine, but storage isn't set up in this test.
    assert.equal(await send(teacher.cookie, 'a.png', png), 503);
});

test('a teacher publishes a module with a video and a PDF, and a student completes it', async () => {
    const t = api(teacher.cookie);
    const s = api(student.cookie);
    const cls = await makeClass();
    await s.post('/api/classes/join', { inviteCode: cls.inviteCode });
    const progress = async () => {
        const { completedCount, lessonCount } = (await s.get(`/api/classes/${cls.id}`)).json.data;
        return `${completedCount} of ${lessonCount}`;
    };

    const lesson = await makeLesson(await makeModule(cls.id, 'Week 1'), 'Introduction', {
        content: '<p>Watch the video, then read the PDF.</p>',
        videoUrl: 'https://youtu.be/dQw4w9WgXcQ',
    });
    assert.equal((await upload(teacher.cookie, lesson, 'notes.pdf', PDF)).status, 201);
    assert.equal(await progress(), '0 of 0', 'drafts stay hidden');

    assert.equal((await t.patch(`/api/lessons/${lesson}`, published)).status, 200);
    assert.equal(await progress(), '0 of 1');

    // The student finds the lesson from the class page and opens everything in it.
    const { modules } = (await s.get(`/api/classes/${cls.id}/content`)).json.data;
    const opened = (await s.get(`/api/lessons/${modules[0].lessons[0].id}`)).json.data;
    assert.match(opened.videoEmbedUrl, /\/embed\/dQw4w9WgXcQ$/);
    const file = await fetch(`${base}/api/files/${opened.files[0].id}`, { headers: { cookie: student.cookie } });
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), PDF);

    assert.equal((await call('PUT', `/api/lessons/${lesson}/completion`, { cookie: student.cookie })).status, 200);
    assert.equal(await progress(), '1 of 1');
    const roster = (await t.get(`/api/classes/${cls.id}/students`)).json.data;
    assert.equal(roster[0].completedCount, 1, 'the teacher sees it too');
});

test('empty updates and unsupported characters are explained, not a server error', async () => {
    const t = api(teacher.cookie);
    const cls = await makeClass();
    const lesson = await makeLesson(await makeModule(cls.id));
    for (const path of [`/api/lessons/${lesson}`, `/api/classes/${cls.id}`]) {
        for (const body of [{}, { id: 1 }]) {
            const res = await t.patch(path, body);
            assert.equal(res.status, 400, path);
            assert.equal(res.json.message, 'There is nothing to change.');
        }
    }
    for (const body of [{ title: 'a\0b' }, { content: '<p>a\0b</p>' }, { links: [{ title: 'a\0', url: 'https://a.test' }] }]) {
        assert.equal((await t.patch(`/api/lessons/${lesson}`, body)).status, 400, Object.keys(body)[0]);
    }
    assert.equal((await t.get('/api/classes?search=%00')).status, 400);
});

// ---- Phase 4 ----

const { quizAttempts, submissionFiles, attemptAnswers } = await import('../src/db/schema');

const put = (cookie: string, path: string, body: unknown) => call('PUT', path, { cookie, body });
const uploadTo = async (cookie: string, path: string, name = 'a.pdf') => {
    const res = await fetch(base + path, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-file-name': name },
        body: new Uint8Array(PDF),
    });
    return { status: res.status, json: (await res.json()) as any };
};
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

/** A class with `student` in it. */
const joinedClass = async () => {
    const cls = await makeClass();
    await api(student.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    return cls as { id: number; inviteCode: string };
};
const makeAssignment = async (classId: number, over: object = published) => {
    const t = api(teacher.cookie);
    const id = (await t.post(`/api/classes/${classId}/assignments`, { title: 'Essay' })).json.data.id as number;
    assert.equal((await t.patch(`/api/assignments/${id}`, over)).status, 200);
    return id;
};

const MC = { type: 'multiple_choice', prompt: '2 + 2?', points: 2, options: ['3', '4', '5'], correctOption: 1 };
const TF = { type: 'true_false', prompt: 'Water is wet', points: 1, correctOption: 0 };
const SHORT = { type: 'short_answer', prompt: 'Why?', points: 3, sampleAnswer: 'SECRET-SAMPLE' };

const makeQuiz = async (classId: number, over: object = {}, list: object[] = [MC, TF, SHORT]) => {
    const t = api(teacher.cookie);
    const id = (await t.post(`/api/classes/${classId}/quizzes`, { title: 'Quiz' })).json.data.id as number;
    const ids: number[] = [];
    for (const q of list) ids.push((await t.post(`/api/quizzes/${id}/questions`, q)).json.data.id);
    const res = await t.patch(`/api/quizzes/${id}`, { status: 'published', ...over });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return { id, ids: ids as [number, number, number] };
};
const start = async (quizId: number, cookie = student.cookie) => api(cookie).post(`/api/quizzes/${quizId}/attempts`, {});
const gradesOf = async (classId: number, cookie = student.cookie) =>
    (await api(cookie).get(`/api/classes/${classId}/grades`)).json.data;

test('assignments: hand in, take back, grade, and stay locked after that', async () => {
    const cls = await joinedClass();
    const id = await makeAssignment(cls.id, { ...published, points: 20, instructions: '<p>Hi<script>x</script></p>' });
    const s = api(student.cookie);
    const t = api(teacher.cookie);
    const save = (body: object) => s.patch(`/api/assignments/${id}/submission`, body);
    const grade = (body: object) => t.patch(`/api/assignments/${id}/grades/${student.id}`, body);
    const row = async () => (await t.get(`/api/assignments/${id}/submissions`)).json.data[0];

    const opened = (await s.get(`/api/assignments/${id}`)).json.data;
    assert.equal(opened.instructions, '<p>Hi</p>');
    assert.equal(opened.submission, null);

    assert.equal((await save({ content: '  ', handIn: true })).status, 400, 'nothing to hand in');
    assert.equal((await save({ content: 'my draft' })).status, 200);
    const file = (await uploadTo(student.cookie, `/api/assignments/${id}/submission/files`)).json.data;
    assert.deepEqual([(await row()).content, (await row()).files, (await row()).submittedAt], ['', [], null], 'drafts are private');
    assert.equal((await t.get(`/api/submission-files/${file.id}`)).status, 404);

    assert.equal((await save({ content: 'final', handIn: true })).status, 200);
    assert.deepEqual([(await row()).content, (await row()).files[0].id, (await row()).late], ['final', file.id, false]);
    assert.equal((await t.get(`/api/submission-files/${file.id}`)).status, 200);
    assert.equal((await save({ content: 'changed' })).status, 409);
    assert.equal((await s.del(`/api/submission-files/${file.id}`)).status, 409);
    assert.equal((await uploadTo(student.cookie, `/api/assignments/${id}/submission/files`)).status, 409);

    assert.equal((await s.post(`/api/assignments/${id}/submission/take-back`, {})).status, 200);
    assert.equal((await save({ content: 'better', handIn: true })).status, 200);

    for (const bad of [21, -1, 'A']) assert.equal((await grade({ grade: bad })).status, 400);
    assert.equal((await grade({ grade: 17.5, feedback: 'Good' })).status, 200);
    const graded = (await s.get(`/api/assignments/${id}`)).json.data.submission;
    assert.deepEqual([graded.grade, graded.feedback], [17.5, 'Good']);
    assert.equal((await s.post(`/api/assignments/${id}/submission/take-back`, {})).status, 409);
    assert.equal((await t.patch(`/api/assignments/${id}`, { points: 10 })).status, 409, 'grade would be over the maximum');

    // Removing the grade lets the student work on it again.
    assert.equal((await grade({ grade: null })).status, 200);
    assert.equal((await s.post(`/api/assignments/${id}/submission/take-back`, {})).status, 200);
});

test('assignments: late, missing, and graded without a submission', async () => {
    const cls = await joinedClass();
    const past = await makeAssignment(cls.id, { ...published, dueAt: inDays(-1) });
    const future = await makeAssignment(cls.id, { ...published, dueAt: inDays(1) });
    const s = api(student.cookie);
    const statuses = async () => {
        const { students } = await gradesOf(cls.id);
        return [past, future].map((id) => students[0].grades[`assignment-${id}`]);
    };
    assert.deepEqual((await statuses()).map((g: any) => g.status), ['missing', 'todo']);
    for (const id of [past, future]) await s.patch(`/api/assignments/${id}/submission`, { content: 'x', handIn: true });
    assert.deepEqual((await statuses()).map((g: any) => [g.status, g.late]), [['submitted', true], ['submitted', false]]);

    const other = await createUser('quiet', 'student');
    await api(other.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const zero = await api(teacher.cookie).patch(`/api/assignments/${past}/grades/${other.id}`, { grade: 0 });
    assert.equal(zero.status, 200);
    assert.equal((await gradesOf(cls.id, other.cookie)).students[0].average, 0);
    assert.equal((await s.patch(`/api/assignments/${past}/grades/${student.id}`, { grade: 100 })).status, 403);
});

test("nobody reaches other people's assignments, quizzes or grades", async () => {
    const cls = await joinedClass();
    const s = api(student.cookie);
    const draft = await makeAssignment(cls.id, { title: 'Draft' });
    const open = await makeAssignment(cls.id);
    const quiz = await makeQuiz(cls.id, { maxAttempts: 1 });
    const attempt = (await start(quiz.id)).json.data.id;
    await s.post(`/api/attempts/${attempt}/submit`, {});
    const mine = (await uploadTo(student.cookie, `/api/assignments/${open}/submission/files`)).json.data.id;
    await s.patch(`/api/assignments/${open}/submission`, { content: 'x', handIn: true });
    assert.equal((await s.get(`/api/assignments/${draft}`)).status, 404);

    // Someone in the same class.
    const mate = await createUser('mate', 'student');
    await api(mate.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const m = api(mate.cookie);
    assert.equal((await m.get(`/api/submission-files/${mine}`)).status, 404);
    assert.equal((await m.del(`/api/submission-files/${mine}`)).status, 404);
    assert.equal((await m.get(`/api/attempts/${attempt}`)).status, 404);
    assert.equal((await m.patch(`/api/attempts/${attempt}/answers`, { answers: [] })).status, 404);
    assert.deepEqual((await gradesOf(cls.id, mate.cookie)).students.map((p: any) => p.id), [mate.id]);
    for (const path of [`/api/assignments/${open}/submissions`, `/api/quizzes/${quiz.id}/attempts`, `/api/classes/${cls.id}/grades.csv`, '/api/questions']) {
        assert.equal((await m.get(path)).status, 403, path);
    }
    assert.equal((await m.patch(`/api/attempts/${attempt}/marks`, { marks: [] })).status, 403);

    // Another teacher, and a student who isn't in the class.
    const rival = api((await createUser('rival4', 'teacher')).cookie);
    const outsider = api((await createUser('outsider', 'student')).cookie);
    for (const path of [`/api/assignments/${open}`, `/api/quizzes/${quiz.id}`, `/api/attempts/${attempt}`, `/api/submission-files/${mine}`, `/api/classes/${cls.id}/grades`, `/api/classes/${cls.id}/coursework`]) {
        assert.equal((await rival.get(path)).status, 404, `rival ${path}`);
        assert.equal((await outsider.get(path)).status, 404, `outsider ${path}`);
    }
    assert.equal((await rival.patch(`/api/assignments/${open}/grades/${student.id}`, { grade: 1 })).status, 404);
    assert.equal((await rival.patch(`/api/questions/${quiz.ids[0]}`, MC)).status, 404);
    assert.equal((await rival.del(`/api/questions/${quiz.ids[0]}`)).status, 404);
    assert.equal((await rival.del(`/api/attempts/${attempt}`)).status, 404);
    assert.equal((await rival.post(`/api/questions/${quiz.ids[0]}/copy-to-bank`, {})).status, 404);
    assert.equal((await outsider.post(`/api/quizzes/${quiz.id}/attempts`, {})).status, 404);
    assert.equal((await outsider.patch(`/api/assignments/${open}/submission`, { content: 'x' })).status, 404);
});

test('quizzes: marked automatically, short answers by the teacher, answers never leak', async () => {
    const cls = await joinedClass();
    const { id, ids: [mc, tf, short] } = await makeQuiz(cls.id, { maxAttempts: 2, timeLimitMinutes: 10 });
    const s = api(student.cookie);
    const t = api(teacher.cookie);
    const noAnswers = (json: unknown) => assert.doesNotMatch(JSON.stringify(json), /correctOption|sampleAnswer|SECRET-SAMPLE|awarded/);

    const intro = (await s.get(`/api/quizzes/${id}`)).json.data;
    noAnswers(intro);
    assert.deepEqual([intro.questionCount, intro.points, intro.canStart, intro.questions], [3, 6, true, undefined]);

    const a1 = (await start(id)).json.data.id;
    const taking = (await s.get(`/api/attempts/${a1}`)).json.data;
    noAnswers(taking);
    assert.ok(taking.secondsLeft > 590 && taking.secondsLeft <= 600);
    assert.equal((await start(id)).json.data.id, a1, 'starting again continues the same attempt');
    assert.equal((await t.get(`/api/attempts/${a1}`)).status, 409);

    const save = (answers: object[]) => s.patch(`/api/attempts/${a1}/answers`, { answers });
    assert.equal((await save([{ questionId: mc, choice: 0 }, { questionId: short, text: 'because' }])).status, 200);
    assert.equal((await save([{ questionId: mc, choice: 1 }])).status, 200, 'answers can be changed');
    assert.equal((await save([{ questionId: mc, choice: 9 }])).status, 400);
    assert.equal((await save([{ questionId: 999999, choice: 0 }])).status, 400);
    assert.equal((await s.get(`/api/attempts/${a1}`)).json.data.questions[0].choice, 1);
    assert.equal((await s.post(`/api/attempts/${a1}/submit`, { answers: [{ questionId: tf, choice: 1 }] })).status, 200);
    assert.equal((await s.post(`/api/attempts/${a1}/submit`, {})).status, 200, 'sending twice is fine');
    assert.equal((await save([{ questionId: tf, choice: 0 }])).status, 409);

    const result = (await s.get(`/api/attempts/${a1}`)).json.data;
    noAnswers(result);
    assert.deepEqual([result.score, result.points, result.toMark, result.showAnswers], [2, 6, 1, false]);
    assert.deepEqual((await gradesOf(cls.id)).students[0].grades[`quiz-${id}`], { status: 'submitted', score: null, late: false });

    const mark = (questionId: number, points: number) => t.patch(`/api/attempts/${a1}/marks`, { marks: [{ questionId, points }] });
    assert.equal((await mark(short, 4)).status, 400);
    assert.equal((await mark(mc, 1)).status, 400);
    assert.equal((await mark(short, 2.5)).status, 200);
    assert.deepEqual((await gradesOf(cls.id)).students[0].grades[`quiz-${id}`], { status: 'graded', score: 4.5, late: false });

    // The best attempt counts, and the answers show once none are left.
    const a2 = (await start(id)).json.data.id;
    await s.post(`/api/attempts/${a2}/submit`, { answers: [{ questionId: tf, choice: 0 }] });
    assert.equal((await gradesOf(cls.id)).students[0].grades[`quiz-${id}`].score, 4.5);
    assert.equal((await start(id)).status, 409);
    const last = (await s.get(`/api/attempts/${a2}`)).json.data;
    assert.equal(last.showAnswers, true);
    assert.equal(last.questions[0].correctOption, 1);

    // Correcting the answer key re-marks everyone.
    assert.equal((await t.patch(`/api/questions/${mc}`, { ...MC, correctOption: 2 })).status, 200);
    assert.equal((await s.get(`/api/attempts/${a1}`)).json.data.score, 2.5);
    assert.equal((await t.patch(`/api/questions/${mc}`, { ...MC, options: ['3', '4'] })).status, 409);
    assert.equal((await t.post(`/api/quizzes/${id}/questions`, TF)).status, 409);
    assert.equal((await t.del(`/api/questions/${tf}`)).status, 409);

    assert.equal((await t.del(`/api/attempts/${a2}`)).status, 200);
    assert.equal((await start(id)).status, 201, 'a removed attempt can be taken again');
});

test('quizzes: time runs out on the server', async () => {
    const cls = await joinedClass();
    const { id, ids: [mc, tf] } = await makeQuiz(cls.id, { timeLimitMinutes: 1, maxAttempts: 1 }, [MC, TF]);
    const s = api(student.cookie);
    const attempt = (await start(id)).json.data.id;
    const expire = (msAgo: number) =>
        db.update(quizAttempts).set({ deadline: new Date(Date.now() - msAgo) }).where(eq(quizAttempts.id, attempt));
    const answer = (questionId: number, choice: number) =>
        s.patch(`/api/attempts/${attempt}/answers`, { answers: [{ questionId, choice }] });

    await answer(mc, 1);
    await expire(5_000);
    assert.equal((await answer(tf, 1)).status, 200, 'a slow connection gets a few extra seconds');
    await expire(20_000);
    assert.equal((await answer(tf, 0)).status, 409);
    assert.equal((await s.post(`/api/attempts/${attempt}/submit`, { answers: [{ questionId: tf, choice: 0 }] })).status, 200);

    const result = (await s.get(`/api/attempts/${attempt}`)).json.data;
    assert.deepEqual([result.finished, result.score], [true, 2], 'saved answers count, late ones do not');
    assert.equal((await gradesOf(cls.id)).students[0].grades[`quiz-${id}`].score, 2);
    assert.equal((await start(id)).status, 409);

    // A closing time ends attempts early and stops new ones.
    const closing = await makeQuiz(cls.id, { timeLimitMinutes: 60, closesAt: new Date(Date.now() + 30_000).toISOString() }, [MC]);
    const open = (await start(closing.id)).json.data.id;
    assert.ok((await s.get(`/api/attempts/${open}`)).json.data.secondsLeft <= 30);
    const closed = await makeQuiz(cls.id, { closesAt: inDays(-1) }, [MC]);
    assert.equal((await start(closed.id)).status, 409);
});

test('quizzes: one attempt even when started many times at once, and shuffled order is kept', async () => {
    const cls = await joinedClass();
    const list = Array.from({ length: 12 }, (_, i) => ({ ...TF, prompt: `Question ${i}` }));
    const { id, ids } = await makeQuiz(cls.id, { shuffle: true, maxAttempts: 3 }, list);
    const started = await Promise.all(Array.from({ length: 8 }, () => start(id)));
    assert.equal(new Set(started.map((r) => r.json.data?.id)).size, 1);

    const attempt = started[0]!.json.data.id;
    const order = async () => (await api(student.cookie).get(`/api/attempts/${attempt}`)).json.data.questions.map((q: any) => q.id);
    const first = await order();
    assert.deepEqual(await order(), first);
    assert.deepEqual([...first].sort((a, b) => a - b), ids);
    assert.notDeepEqual(first, ids);

    // Answers saved from two tabs at once don't break anything.
    const saves = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        api(student.cookie).patch(`/api/attempts/${attempt}/answers`, { answers: ids.map((questionId) => ({ questionId, choice: i % 2 })) })));
    assert.ok(saves.every((r) => r.status === 200));
    assert.equal(await db.$count(attemptAnswers, eq(attemptAnswers.attemptId, attempt)), 12);
});

test('questions are checked, reordered and reused from the bank', async () => {
    const cls = await makeClass();
    const t = api(teacher.cookie);
    const quiz = (await t.post(`/api/classes/${cls.id}/quizzes`, { title: 'Empty' })).json.data.id;
    assert.equal((await t.patch(`/api/quizzes/${quiz}`, published)).status, 409, 'needs a question');
    const add = (body: object) => t.post(`/api/quizzes/${quiz}/questions`, body);
    for (const bad of [
        { ...MC, options: ['only one'], correctOption: 0 }, { ...MC, options: ['a', 'a'] }, { ...MC, correctOption: 3 },
        { ...MC, prompt: ' ' }, { ...TF, correctOption: 2 }, { ...SHORT, points: 0 }, { ...MC, type: 'essay' },
    ]) assert.equal((await add(bad)).status, 400, JSON.stringify(bad));

    const first = (await add(MC)).json.data.id;
    assert.equal((await t.post(`/api/questions/${first}/copy-to-bank`, {})).status, 201);
    assert.equal((await t.post('/api/questions', { ...SHORT, prompt: `Bank ${run}` })).status, 201);
    const bank = (await t.get('/api/questions?limit=100')).json;
    assert.ok(bank.pagination.total >= 2);
    const banked = (await t.get(`/api/questions?search=Bank ${run}&type=short_answer`)).json.data;
    assert.equal(banked.length, 1);

    assert.equal((await t.post(`/api/quizzes/${quiz}/questions/from-bank`, { ids: [banked[0].id] })).status, 201);
    const notMine = await api(admin.cookie).post(`/api/quizzes/${quiz}/questions/from-bank`, { ids: [banked[0].id] });
    assert.equal(notMine.status, 404, "other people's banks are private");

    // The quiz has its own copy, so changing the bank doesn't change the quiz.
    await t.patch(`/api/questions/${banked[0].id}`, { ...SHORT, prompt: 'Changed' });
    const list = async () => (await t.get(`/api/quizzes/${quiz}`)).json.data.questions;
    assert.deepEqual((await list()).map((q: any) => q.prompt), [MC.prompt, `Bank ${run}`]);

    const ids = (await list()).map((q: any) => q.id);
    assert.equal((await put(teacher.cookie, `/api/quizzes/${quiz}/questions/order`, { ids: ids.reverse() })).status, 200);
    assert.deepEqual((await list()).map((q: any) => q.id), ids);
    await t.patch(`/api/quizzes/${quiz}`, published);
    assert.equal((await t.del(`/api/questions/${ids[0]}`)).status, 200);
    assert.equal((await t.del(`/api/questions/${ids[1]}`)).status, 409, 'published quizzes keep one question');
});

test('gradebook: averages, privacy and a CSV that is safe to open', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const evil = await createUser('evil', 'student');
    await db.update(user).set({ name: '=HYPERLINK("http://x")' }).where(eq(user.id, evil.id));
    await api(evil.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });

    const essay = await makeAssignment(cls.id, { ...published, points: 10, title: 'Essay, "part 1"', dueAt: inDays(2) });
    await makeAssignment(cls.id, { title: 'Hidden draft' });
    const quiz = await makeQuiz(cls.id, { maxAttempts: 1, closesAt: inDays(1) }, [{ ...MC, points: 30 }]);
    await t.patch(`/api/assignments/${essay}/grades/${student.id}`, { grade: 5 });
    assert.equal((await gradesOf(cls.id)).students[0].average, 50, 'work not done yet does not count');

    const attempt = (await start(quiz.id)).json.data.id;
    await api(student.cookie).post(`/api/attempts/${attempt}/submit`, { answers: [{ questionId: quiz.ids[0], choice: 1 }] });
    const book = await gradesOf(cls.id, teacher.cookie);
    assert.deepEqual(book.work.map((w: any) => w.key), [`quiz-${quiz.id}`, `assignment-${essay}`]);
    assert.equal(book.students.find((p: any) => p.id === student.id).average, 87.5, 'weighted by points: 35 of 40');
    assert.equal(book.students.find((p: any) => p.id === evil.id).average, null);

    const list = (await t.get(`/api/classes/${cls.id}/coursework`)).json.data.work;
    assert.deepEqual(list.map((w: any) => [w.title, w.draft, w.handedIn]), [['Quiz', false, 1], ['Essay, "part 1"', false, 1], ['Hidden draft', true, 0]]);
    assert.equal((await api(student.cookie).get(`/api/classes/${cls.id}/coursework`)).json.data.work.length, 2);

    const res = await fetch(`${base}/api/classes/${cls.id}/grades.csv`, { headers: { cookie: teacher.cookie } });
    assert.match(res.headers.get('content-disposition')!, /attachment; filename="Section A grades\.csv"/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'tells Excel it is UTF-8');
    const csv = bytes.subarray(3).toString();
    assert.ok(csv.startsWith('"Name","Email","Quiz (out of 30)","Essay, ""part 1"" (out of 10)","Average %"\r\n'), csv);
    assert.ok(csv.includes(`"'=HYPERLINK(""http://x"")"`));
    assert.ok(csv.includes(`"${student.email}",30,5,87.5\r\n`));
});

test('deleting assignments, students and classes removes their files', async () => {
    const paths = async (fileId: number) => {
        const [row] = await db.select().from(submissionFiles).where(eq(submissionFiles.id, fileId));
        return `uploads/test/${row!.storageKey.split(':')[1]}`;
    };
    const cls = await makeClass();
    const leaver = await createUser('leaver', 'student');
    await api(leaver.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const handIn = async (cookie: string) => {
        const id = await makeAssignment(cls.id);
        assert.equal((await uploadTo(teacher.cookie, `/api/assignments/${id}/files`)).status, 201);
        return { id, path: await paths((await uploadTo(cookie, `/api/assignments/${id}/submission/files`)).json.data.id) };
    };
    const one = await handIn(leaver.cookie);
    assert.ok(await exists(one.path));
    assert.equal((await api(teacher.cookie).del(`/api/assignments/${one.id}`)).status, 200);
    assert.ok(!(await exists(one.path)));

    const two = await handIn(leaver.cookie);
    assert.equal((await api(admin.cookie).del(`/api/users/${leaver.id}`)).status, 200);
    assert.ok(!(await exists(two.path)));

    await api(student.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const three = await handIn(student.cookie);
    assert.equal((await api(admin.cookie).del(`/api/classes/${cls.id}`)).status, 200);
    assert.ok(!(await exists(three.path)));
});

// ---- Phase 5: communication ----

const { notifications } = await import('../src/db/schema');
const { createDeadlineReminders, sendSummaries } = await import('../src/lib/notification-job');

const inbox = async (cookie: string, classId: number) =>
    (await api(cookie).get('/api/notifications?limit=100')).json.data
        .filter((n: any) => n.class.id === classId);
const texts = async (cookie: string, classId: number) => (await inbox(cookie, classId)).map((n: any) => n.text).sort();
const post = { title: 'Hello', content: 'First <b>post</b>' };

test('announcements: staff post, students read and are told', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const s = api(student.cookie);
    const path = `/api/classes/${cls.id}/announcements`;
    assert.equal((await s.post(path, post)).status, 403);
    assert.equal((await t.post(path, { title: 'Hello', content: '  ' })).status, 400);
    const { id } = (await t.post(path, post)).json.data;

    const [seen] = (await s.get(path)).json.data;
    assert.deepEqual([seen.content, seen.author.id, seen.editedAt], [post.content, teacher.id, null]);
    assert.equal(seen.author.email, undefined, 'email addresses stay private');
    assert.deepEqual(await texts(student.cookie, cls.id), ['Announcement: Hello']);
    assert.deepEqual(await texts(teacher.cookie, cls.id), []);

    const outsider = await createUser('outsider5', 'teacher');
    const o = api(outsider.cookie);
    assert.deepEqual(
        [(await o.get(path)).status, (await o.post(path, post)).status, (await o.patch(`/api/announcements/${id}`, post)).status, (await o.del(`/api/announcements/${id}`)).status],
        [404, 404, 404, 404]
    );
    assert.equal((await t.patch(`/api/announcements/${id}`, { content: 'Fixed' })).status, 200);
    assert.ok((await s.get(path)).json.data[0].editedAt);
    assert.equal((await t.del(`/api/announcements/${id}`)).status, 200);
    assert.deepEqual(await texts(student.cookie, cls.id), []);
});

test('discussions: reply, edit your own, and moderation by the teacher', async () => {
    const cls = await joinedClass();
    const other = await createUser('classmate', 'student');
    await api(other.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    const stranger = await createUser('stranger5', 'student');
    const [t, s, o, x] = [teacher, student, other, stranger].map((u) => api(u.cookie)) as [any, any, any, any];

    const topic = (await s.post(`/api/classes/${cls.id}/discussions`, post)).json.data;
    const path = `/api/discussions/${topic.id}`;
    assert.deepEqual(await texts(teacher.cookie, cls.id), ['New discussion: Hello']);
    assert.deepEqual(await texts(other.cookie, cls.id), [], 'a classmate has not joined the conversation');

    for (const [method, url, body] of [
        ['GET', `/api/classes/${cls.id}/discussions`], ['POST', `/api/classes/${cls.id}/discussions`, post],
        ['GET', path], ['GET', `${path}/replies`], ['POST', `${path}/replies`, { content: 'x' }],
        ['PATCH', path, { title: 'xx' }], ['DELETE', path],
    ] as [string, string, unknown?][]) {
        assert.equal((await call(method, url, { cookie: stranger.cookie, body })).status, 404, `${method} ${url}`);
    }

    const reply = (await o.post(`${path}/replies`, { content: 'Me too' })).json.data;
    await o.post(`${path}/replies`, { content: 'And again' });
    assert.deepEqual(await texts(student.cookie, cls.id), ['New replies in: Hello'], 'one, not two');
    assert.deepEqual(await texts(other.cookie, cls.id), [], 'not about your own reply');
    assert.equal((await s.get(`/api/classes/${cls.id}/discussions`)).json.data[0].replyCount, 2);

    assert.equal((await x.patch(`/api/replies/${reply.id}`, { content: 'x' })).status, 404);
    assert.equal((await s.patch(`/api/replies/${reply.id}`, { content: 'x' })).status, 403);
    assert.equal((await s.del(`/api/replies/${reply.id}`)).status, 403);
    assert.equal((await t.patch(`/api/replies/${reply.id}`, { content: 'x' })).status, 403, 'staff cannot rewrite posts');
    assert.equal((await t.patch(path, { title: 'Other' })).status, 403);
    assert.equal((await o.patch(`/api/replies/${reply.id}`, { content: 'Edited' })).status, 200);
    assert.equal((await s.del(path)).status, 409, 'has replies');
    assert.equal((await s.patch(path, { locked: true })).status, 403);

    assert.equal((await t.patch(path, { locked: true })).status, 200);
    assert.equal((await o.post(`${path}/replies`, { content: 'x' })).status, 409);
    assert.equal((await o.patch(`/api/replies/${reply.id}`, { content: 'x' })).status, 409);
    assert.equal((await s.patch(path, { title: 'Changed' })).status, 409);
    assert.equal((await t.post(`${path}/replies`, { content: 'Closing this' })).status, 201);
    assert.deepEqual(await texts(other.cookie, cls.id), ['New replies in: Hello']);

    assert.equal((await t.del(`/api/replies/${reply.id}`)).status, 200);
    const left = (await s.get(`${path}/replies`)).json.data;
    assert.deepEqual(left.map((r: any) => r.content), ['And again', 'Closing this'], 'oldest first');

    // Posts stay when their author's account goes.
    assert.equal((await api(admin.cookie).del(`/api/users/${other.id}`)).status, 200);
    assert.equal((await s.get(`${path}/replies`)).json.data[0].author, null);
    assert.equal((await t.del(path)).status, 200);
    assert.deepEqual(await texts(student.cookie, cls.id), []);
});

test('people who left the class are not told about replies', async () => {
    const cls = await joinedClass();
    const leaver = await createUser('leaver5', 'student');
    const l = api(leaver.cookie);
    await l.post('/api/classes/join', { inviteCode: cls.inviteCode });
    const { id } = (await l.post(`/api/classes/${cls.id}/discussions`, post)).json.data;
    await api(teacher.cookie).post(`/api/discussions/${id}/replies`, { content: 'Answer' });
    assert.equal((await inbox(leaver.cookie, cls.id)).length, 1);
    assert.equal((await l.del(`/api/classes/${cls.id}/students/${leaver.id}`)).status, 200);
    assert.equal((await inbox(leaver.cookie, cls.id)).length, 0);
    await api(teacher.cookie).post(`/api/discussions/${id}/replies`, { content: 'Again' });
    assert.equal((await inbox(leaver.cookie, cls.id)).length, 0);
});

test('publishing and grading notify once, and unpublishing takes it back', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const module = await makeModule(cls.id);
    const lesson = await makeLesson(module, 'Loops', {});
    const see = () => texts(student.cookie, cls.id);
    assert.deepEqual(await see(), [], 'drafts are private');
    await t.patch(`/api/lessons/${lesson}`, published);
    await t.patch(`/api/lessons/${lesson}`, { title: 'Loops!' });
    assert.deepEqual(await see(), ['New lesson: Loops!'], 'the new title, told once');
    await t.patch(`/api/lessons/${lesson}`, { status: 'draft' });
    assert.deepEqual(await see(), []);

    const essay = await makeAssignment(cls.id, { ...published, title: 'Essay' });
    const grade = (body: object) => t.patch(`/api/assignments/${essay}/grades/${student.id}`, body);
    await grade({ grade: 5 });
    assert.deepEqual(await see(), ['Graded: Essay', 'New assignment: Essay']);
    const s = api(student.cookie);
    await s.post('/api/notifications/read', {});
    await grade({ grade: 5 });
    const unread = async () => (await inbox(student.cookie, cls.id)).filter((n: any) => !n.readAt).map((n: any) => n.text);
    assert.deepEqual(await unread(), [], 'saving the same grade again is not news');
    await grade({ grade: 6 });
    assert.deepEqual(await unread(), ['Graded: Essay']);
    await grade({ grade: null });
    assert.deepEqual(await see(), ['New assignment: Essay']);

    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz' });
    const attempt = (await start(quizId)).json.data.id;
    const questions = (await s.get(`/api/attempts/${attempt}`)).json.data.questions;
    const short = questions.find((q: any) => q.type === 'short_answer').id;
    await s.post(`/api/attempts/${attempt}/submit`, { answers: [{ questionId: short, text: 'Because' }] });
    assert.ok(!(await see()).includes('Marked: Quiz'));
    await t.patch(`/api/attempts/${attempt}/marks`, { marks: [{ questionId: short, points: 1 }] });
    assert.ok((await see()).includes('Marked: Quiz'));

    await t.del(`/api/attempts/${attempt}`);
    assert.ok(!(await see()).includes('Marked: Quiz'), 'they can start again, so there is no mark');

    await t.del(`/api/quizzes/${quizId}`);
    await t.del(`/api/assignments/${essay}`);
    assert.deepEqual(await see(), []);
});

test('notifications follow changes to what they are about', async () => {
    const cls = await joinedClass();
    const [t, s] = [api(teacher.cookie), api(student.cookie)];
    const see = () => texts(student.cookie, cls.id);

    const essay = await makeAssignment(cls.id, { ...published, title: 'Esay', dueAt: inDays(3) });
    await t.patch(`/api/assignments/${essay}/grades/${student.id}`, { grade: 5 });
    await s.post('/api/notifications/read', {});
    const dueAt = inDays(6);
    await t.patch(`/api/assignments/${essay}`, { title: 'Essay', dueAt });
    const now = await inbox(student.cookie, cls.id);
    assert.deepEqual(now.map((n: any) => n.text).sort(), ['Graded: Essay', 'New assignment: Essay']);
    assert.equal(new Date(now.find((n: any) => n.kind === 'assignment').dueAt).getTime(), new Date(dueAt).getTime());
    assert.equal(now.find((n: any) => n.kind === 'assignment_grade').dueAt, null);
    assert.ok(now.every((n: any) => n.readAt), 'a correction is not news');
    await t.patch(`/api/assignments/${essay}`, { status: 'draft' });
    assert.deepEqual(await see(), [], 'the grade would lead to a page they cannot open');

    const { id } = (await t.post(`/api/classes/${cls.id}/announcements`, { ...post, title: 'Tirp' })).json.data;
    await t.patch(`/api/announcements/${id}`, { title: 'Trip' });
    const topic = (await t.post(`/api/classes/${cls.id}/discussions`, { ...post, title: 'Qestions' })).json.data;
    await t.patch(`/api/discussions/${topic.id}`, { title: 'Questions' });
    assert.deepEqual(await see(), ['Announcement: Trip', 'New discussion: Questions']);
});

test('notifications are private and can be marked as read', async () => {
    const cls = await joinedClass();
    await api(teacher.cookie).post(`/api/classes/${cls.id}/announcements`, post);
    const [mine] = await inbox(student.cookie, cls.id);
    const nosy = await createUser('nosy5', 'student');
    await api(nosy.cookie).post('/api/notifications/read', { ids: [mine.id] });
    assert.equal((await inbox(student.cookie, cls.id))[0].readAt, null);
    assert.equal((await inbox(nosy.cookie, cls.id)).length, 0);

    const s = api(student.cookie);
    const count = async () => (await s.get('/api/notifications/unread')).json.data.count;
    const before = await count();
    await s.post('/api/notifications/read', { ids: [mine.id] });
    assert.equal(await count(), before - 1);
    assert.equal((await call('GET', '/api/notifications')).status, 401);
});

test('deadline reminders: one each, only for work not done, renewed when the date moves', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const soon = await makeAssignment(cls.id, { ...published, title: 'Soon', dueAt: inDays(1) });
    const done = await makeAssignment(cls.id, { ...published, title: 'Done', dueAt: inDays(1) });
    await makeAssignment(cls.id, { ...published, title: 'Later', dueAt: inDays(5) });
    await makeAssignment(cls.id, { ...published, title: 'Past', dueAt: inDays(-1) });
    await makeAssignment(cls.id, { title: 'Draft', dueAt: inDays(1) });
    await makeQuiz(cls.id, { ...published, title: 'Quiz', closesAt: inDays(1) });
    await api(student.cookie).patch(`/api/assignments/${done}/submission`, { content: 'x', handIn: true });

    await Promise.all([createDeadlineReminders(), createDeadlineReminders()]);
    const reminders = async () => (await texts(student.cookie, cls.id)).filter((text: string) => / soon: /.test(text));
    assert.deepEqual(await reminders(), ['Closing soon: Quiz', 'Due soon: Soon']);

    await t.patch(`/api/assignments/${soon}`, { dueAt: inDays(4) });
    await createDeadlineReminders();
    assert.deepEqual(await reminders(), ['Closing soon: Quiz']);
    await t.patch(`/api/assignments/${soon}`, { dueAt: inDays(1.2) });
    await createDeadlineReminders();
    assert.deepEqual(await reminders(), ['Closing soon: Quiz', 'Due soon: Soon']);
});

test('summary email: unread only, once a day, can be turned off, and stops at the limit', async () => {
    // Everyone else's waiting news would take up the limit.
    await db.update(notifications).set({ readAt: new Date() });
    const cls = await makeClass();
    const [reader, off, idle] = [await createUser('reader', 'student'), await createUser('off', 'student'), await createUser('idle', 'student')];
    for (const u of [reader, off, idle]) await api(u.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode });
    assert.equal((await api(off.cookie).patch('/api/settings/notifications', { emailSummary: false })).status, 200);
    assert.equal((await api(off.cookie).get('/api/settings/notifications')).json.data.emailSummary, false);
    await api(teacher.cookie).post(`/api/classes/${cls.id}/announcements`, { ...post, title: 'Trip' });
    await api(teacher.cookie).post(`/api/classes/${cls.id}/announcements`, { ...post, title: 'Exam' });
    await api(idle.cookie).post('/api/notifications/read', {});

    const day = (hours: number) => {
        const date = new Date();
        date.setUTCDate(date.getUTCDate() + 1);
        date.setUTCHours(hours, 0, 0, 0);
        return date;
    };
    const sent = (u: typeof reader) => emails.filter((m) => m.includes(`To: ${u.email}`) && m.includes('in LearnWise'));

    await sendSummaries(day(6), 100);
    await sendSummaries(day(8), 0);
    assert.equal(sent(reader).length, 0, 'too early, and no room');

    await Promise.all([sendSummaries(day(8), 100), sendSummaries(day(8), 100)]);
    assert.equal(sent(reader).length, 1);
    assert.match(sent(reader)[0]!, /You have 2 updates in LearnWise\n- Announcement: Exam \(Section A\)\n- Announcement: Trip/);
    assert.deepEqual([sent(off).length, sent(idle).length], [0, 0]);

    await api(teacher.cookie).post(`/api/classes/${cls.id}/announcements`, { ...post, title: 'Third' });
    await sendSummaries(day(20), 100);
    assert.equal(sent(reader).length, 1, 'once a day');
    await sendSummaries(day(32), 100);
    assert.equal(sent(reader).length, 2);
    assert.match(sent(reader)[1]!, /You have 1 update in LearnWise\n- Announcement: Third/);
});

test('calendar: deadlines and lesson times of your own active classes', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const schedules = [{ day: 'Monday', startTime: '09:00', endTime: '10:00' }];
    await t.patch(`/api/classes/${cls.id}`, { schedules });
    await makeAssignment(cls.id, { ...published, title: 'In month', dueAt: '2027-03-15T12:00:00.000Z' });
    await makeAssignment(cls.id, { title: 'Draft', dueAt: '2027-03-16T12:00:00.000Z' });
    await makeAssignment(cls.id, { ...published, title: 'Far away', dueAt: '2027-06-15T12:00:00.000Z' });
    const see = async (cookie: string) => {
        const { classes, deadlines } = (await api(cookie).get('/api/calendar/2027-03')).json.data;
        return [classes.filter((c: any) => c.id === cls.id), deadlines.filter((d: any) => d.classId === cls.id).map((d: any) => d.title)];
    };
    assert.deepEqual(await see(student.cookie), [[{ id: cls.id, name: 'Section A', schedules }], ['In month']]);
    assert.deepEqual((await see(teacher.cookie))[1], ['In month', 'Draft']);
    const stranger = await createUser('stranger6', 'student');
    assert.deepEqual(await see(stranger.cookie), [[], []]);
    assert.equal((await api(student.cookie).get('/api/calendar/2027-13')).status, 404);
    await t.patch(`/api/classes/${cls.id}`, { status: 'archived' });
    assert.deepEqual(await see(student.cookie), [[], []]);
});

// ---- Notification edge cases ----

const { env } = await import('../src/config/env');
const { assignments, summaryDays } = await import('../src/db/schema');
const { removeNotifications } = await import('../src/lib/notifications');

const unreadTexts = async (cookie: string, classId: number) =>
    (await inbox(cookie, classId)).filter((n: any) => !n.readAt).map((n: any) => n.text).sort();
const newStudents = async (names: string[], cls: { inviteCode: string }) => {
    const people = await Promise.all(names.map((name) => createUser(name, 'student')));
    for (const u of people) {
        assert.equal((await api(u.cookie).post('/api/classes/join', { inviteCode: cls.inviteCode })).status, 201);
    }
    return people;
};
/** A finished attempt at a new quiz, with one short answer to mark. */
const finishedAttempt = async (quizId: number, cookie = student.cookie) => {
    const id = (await start(quizId, cookie)).json.data.id as number;
    const { questions } = (await api(cookie).get(`/api/attempts/${id}`)).json.data;
    const questionId = questions.find((q: any) => q.type === 'short_answer').id as number;
    await api(cookie).post(`/api/attempts/${id}/submit`, { answers: [{ questionId, text: 'Because' }] });
    return {
        id,
        mark: async (points: number) => {
            const res = await api(teacher.cookie).patch(`/api/attempts/${id}/marks`, { marks: [{ questionId, points }] });
            assert.equal(res.status, 200, JSON.stringify(res.json));
        },
    };
};

test('reminders go away once the work is handed in, graded or started', async () => {
    const cls = await joinedClass();
    const [t, s] = [api(teacher.cookie), api(student.cookie)];
    const handedIn = await makeAssignment(cls.id, { ...published, title: 'Essay', dueAt: inDays(1) });
    const graded = await makeAssignment(cls.id, { ...published, title: 'Talk', dueAt: inDays(1) });
    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz', closesAt: inDays(1) });
    const reminders = async () => (await texts(student.cookie, cls.id)).filter((text: string) => / soon: /.test(text));
    await createDeadlineReminders();
    assert.deepEqual(await reminders(), ['Closing soon: Quiz', 'Due soon: Essay', 'Due soon: Talk']);

    await s.patch(`/api/assignments/${handedIn}/submission`, { content: 'Draft' });
    assert.equal((await reminders()).length, 3, 'a saved draft is not handed in');
    await s.patch(`/api/assignments/${handedIn}/submission`, { content: 'Done', handIn: true });
    assert.deepEqual(await reminders(), ['Closing soon: Quiz', 'Due soon: Talk']);
    await t.patch(`/api/assignments/${graded}/grades/${student.id}`, { grade: 1 });
    assert.deepEqual(await reminders(), ['Closing soon: Quiz']);
    await start(quizId);
    assert.deepEqual(await reminders(), []);
    await createDeadlineReminders();
    assert.deepEqual(await reminders(), []);
});

test('no reminder is left behind for work deleted while reminders are being made', async () => {
    const cls = await joinedClass();
    const id = await makeAssignment(cls.id, { ...published, title: 'Gone', dueAt: inDays(1) });
    let job: Promise<void> | undefined;
    await db.transaction(async (tx) => {
        await tx.select().from(assignments).where(eq(assignments.id, id)).for('update');
        await removeNotifications(tx, ['assignment', 'assignment_due', 'assignment_grade'], [id]);
        await tx.delete(assignments).where(eq(assignments.id, id));
        job = createDeadlineReminders();
        // Long enough for the job to have seen the assignment, which isn't deleted yet for others.
        await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await job;
    assert.deepEqual(await texts(student.cookie, cls.id), []);
});

test('taking work back to draft hides grades, and publishing again shows them', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const [other] = await newStudents(['undone'], cls);
    const essay = await makeAssignment(cls.id, { ...published, title: 'Esay' });
    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz' });
    await t.patch(`/api/assignments/${essay}/grades/${student.id}`, { grade: 5 });
    await (await finishedAttempt(quizId)).mark(1);
    const unread = async () => (await api(student.cookie).get('/api/notifications/unread')).json.data.count;
    const before = await unread();

    for (const path of [`/api/assignments/${essay}`, `/api/quizzes/${quizId}`]) await t.patch(path, { status: 'draft' });
    assert.deepEqual(await texts(student.cookie, cls.id), []);
    assert.equal(await unread(), before - 4, 'hidden ones are not counted');
    await api(student.cookie).post('/api/notifications/read', {});
    await t.patch(`/api/assignments/${essay}`, { title: 'Essay' });

    for (const path of [`/api/assignments/${essay}`, `/api/quizzes/${quizId}`]) await t.patch(path, published);
    assert.deepEqual(await unreadTexts(student.cookie, cls.id), ['Graded: Essay', 'Marked: Quiz'], 'not new work, and still unread');
    assert.deepEqual(await texts(other!.cookie, cls.id), ['New assignment: Essay', 'New quiz: Quiz']);
});

test('quiz marks: told once, and again only if a mark changes', async () => {
    const cls = await joinedClass();
    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz' });
    const { mark } = await finishedAttempt(quizId);
    const unread = () => unreadTexts(student.cookie, cls.id);
    const read = () => api(student.cookie).post('/api/notifications/read', {});
    await read();
    await mark(0);
    assert.deepEqual(await unread(), ['Marked: Quiz'], 'zero is a mark too');
    await read();
    await mark(0);
    assert.deepEqual(await unread(), []);
    await mark(2);
    assert.deepEqual(await unread(), ['Marked: Quiz']);
});

test('marking a quiz in draft gives no dead link', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz' });
    const { mark } = await finishedAttempt(quizId);
    await t.patch(`/api/quizzes/${quizId}`, { status: 'draft' });
    await mark(1);
    assert.deepEqual(await texts(student.cookie, cls.id), []);
    await t.patch(`/api/quizzes/${quizId}`, published);
    assert.deepEqual(await texts(student.cookie, cls.id), ['Marked: Quiz'], 'told once they can open it');
});

test('marking the quiz of someone who left the class does not notify them', async () => {
    const cls = await makeClass();
    const [leaver] = await newStudents(['quizleaver'], cls);
    const { id: quizId } = await makeQuiz(cls.id);
    const { mark } = await finishedAttempt(quizId, leaver!.cookie);
    await api(leaver!.cookie).del(`/api/classes/${cls.id}/students/${leaver!.id}`);
    await mark(1);
    assert.deepEqual(await texts(leaver!.cookie, cls.id), []);
});

test('deleting an attempt keeps the news about another marked one', async () => {
    const cls = await joinedClass();
    const { id: quizId } = await makeQuiz(cls.id, { title: 'Quiz', maxAttempts: 3 });
    const first = await finishedAttempt(quizId);
    await first.mark(1);
    const second = await finishedAttempt(quizId);
    const isTold = async () => (await texts(student.cookie, cls.id)).includes('Marked: Quiz');
    await api(teacher.cookie).del(`/api/attempts/${second.id}`);
    assert.ok(await isTold());
    await finishedAttempt(quizId);
    await api(teacher.cookie).del(`/api/attempts/${first.id}`);
    assert.ok(!(await isTold()), 'the attempt that is left has not been marked');
});

test('an empty change to an announcement is refused', async () => {
    const cls = await joinedClass();
    const t = api(teacher.cookie);
    const { id } = (await t.post(`/api/classes/${cls.id}/announcements`, post)).json.data;
    assert.equal((await t.patch(`/api/announcements/${id}`, {})).status, 400);
    assert.equal((await t.get(`/api/classes/${cls.id}/announcements`)).json.data[0].editedAt, null);
});

test('deleting a reply takes back its notification and its place in the list', async () => {
    const cls = await joinedClass();
    const [t, s] = [api(teacher.cookie), api(student.cookie)];
    const path = `/api/classes/${cls.id}/discussions`;
    const old = (await s.post(path, { ...post, title: 'Old' })).json.data;
    await s.post(path, { ...post, title: 'Newer' });
    const order = async () => (await s.get(path)).json.data.map((d: any) => d.title);
    const say = async (who: typeof t, content: string) =>
        (await who.post(`/api/discussions/${old.id}/replies`, { content })).json.data.id as number;

    const spam = await say(t, 'Spam');
    assert.deepEqual(await order(), ['Old', 'Newer']);
    await t.del(`/api/replies/${spam}`);
    assert.deepEqual(await order(), ['Newer', 'Old']);
    assert.deepEqual(await texts(student.cookie, cls.id), []);

    const kept = await say(t, 'Useful');
    const mine = await say(s, 'Thanks');
    assert.ok((await texts(teacher.cookie, cls.id)).includes('New replies in: Old'));
    await s.del(`/api/replies/${mine}`);
    assert.ok(!(await texts(teacher.cookie, cls.id)).includes('New replies in: Old'), 'only their own reply is left');
    assert.deepEqual(await texts(student.cookie, cls.id), ['New replies in: Old']);
    const [seen] = (await s.get(`/api/discussions/${old.id}/replies`)).json.data;
    assert.equal(seen.id, kept);
    assert.equal((await s.get(`/api/discussions/${old.id}`)).json.data.lastPostAt, seen.createdAt);
});

test('an admin who gets another role loses notifications for classes they cannot open', async () => {
    const cls = await makeClass();
    const [viaApp, viaScript] = [await createUser('exadmin1', 'admin'), await createUser('exadmin2', 'admin')];
    const { id } = (await api(teacher.cookie).post(`/api/classes/${cls.id}/discussions`, post)).json.data;
    for (const u of [viaApp, viaScript]) await api(u.cookie).post(`/api/discussions/${id}/replies`, { content: 'Hi' });
    await api(teacher.cookie).post(`/api/discussions/${id}/replies`, { content: 'Hello' });
    const count = (u: typeof viaApp) => db.$count(notifications, eq(notifications.userId, u.id));
    assert.deepEqual([await count(viaApp), await count(viaScript)], [1, 1]);

    assert.equal((await api(admin.cookie).patch(`/api/users/${viaApp.id}`, { role: 'teacher' })).status, 200);
    // process.env has the test database, set at the top of this file.
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/scripts/set-role.ts', viaScript.email, 'student']);
    assert.deepEqual([await count(viaApp), await count(viaScript)], [0, 0]);
    const [row] = await db.select().from(user).where(eq(user.id, viaScript.id));
    assert.equal(row!.role, 'student');
});

// ---- Summary emails ----

/** A time on a day in 2040, so these tests don't get in each other's way. */
const at = (day: number, hours: number) => new Date(Date.UTC(2040, 0, day, hours));

/** Students with one unread announcement each, and nobody else with news. */
const readers = async (names: string[]) => {
    await db.update(notifications).set({ readAt: new Date() });
    const cls = await makeClass();
    const people = await newStudents(names, cls);
    const tell = (title: string) => api(teacher.cookie).post(`/api/classes/${cls.id}/announcements`, { ...post, title });
    await tell('First');
    return { cls, people, tell };
};

/** Pretends to be Resend. Returns the addresses it was asked to email. */
const fakeResend = (t: TestContext, answer: (to: string) => Response | Error = () => Response.json({ id: '1' })) => {
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    const { RESEND_API_KEY } = env;
    env.RESEND_API_KEY = 'test-key';
    t.after(() => { env.RESEND_API_KEY = RESEND_API_KEY; });
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        if (url !== 'https://api.resend.com/emails') return realFetch(url, init);
        const { to } = JSON.parse(String(init.body));
        asked.push(to);
        const result = answer(to);
        if (result instanceof Error) throw result;
        return result;
    });
    return asked;
};
const refuse = (status: number, name: string, message: string) => Response.json({ name, message }, { status });
const sentOn = async (day: number) =>
    (await db.select().from(summaryDays).where(eq(summaryDays.day, at(day, 0).toISOString().slice(0, 10))))[0]?.sent ?? 0;

test('summaries leave out archived classes and grades of work in draft', async (t) => {
    const { cls, people } = await readers(['archived1']);
    const asked = fakeResend(t);
    await api(teacher.cookie).patch(`/api/classes/${cls.id}`, { status: 'archived' });
    await sendSummaries(at(1, 12), 100);
    assert.deepEqual(asked, []);

    await api(teacher.cookie).patch(`/api/classes/${cls.id}`, { status: 'active' });
    await api(people[0]!.cookie).post('/api/notifications/read', {});
    const essay = await makeAssignment(cls.id);
    await api(teacher.cookie).patch(`/api/assignments/${essay}/grades/${people[0]!.id}`, { grade: 1 });
    await api(teacher.cookie).patch(`/api/assignments/${essay}`, { status: 'draft' });
    await sendSummaries(at(1, 12), 100);
    assert.deepEqual(asked, []);
    await api(teacher.cookie).patch(`/api/assignments/${essay}`, published);
    await sendSummaries(at(1, 12), 100);
    assert.deepEqual(asked, [people[0]!.email]);
});

test('a summary that may have arrived is not sent again that day', async (t) => {
    const { people: [reader] } = await readers(['slow1']);
    let result: Response | Error = new DOMException('Timed out', 'TimeoutError') as Error;
    const asked = fakeResend(t, () => result);
    await sendSummaries(at(3, 12), 100);
    result = Response.json({ id: '1' });
    await sendSummaries(at(3, 13), 100);
    assert.equal(asked.length, 1);
    await sendSummaries(at(4, 12), 100);
    assert.deepEqual(asked, [reader!.email, reader!.email]);
});

test('a summary that never reached Resend is sent an hour later', async (t) => {
    await readers(['offline1']);
    let result: Response | Error = new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    const asked = fakeResend(t, () => result);
    await sendSummaries(at(6, 12), 100);
    assert.equal(await sentOn(6), 0);
    result = Response.json({ id: '1' });
    await sendSummaries(at(6, 13), 100);
    assert.equal(asked.length, 2);
    assert.equal(await sentOn(6), 1);
});

test('a wrong sender address costs nobody their summary, a wrong recipient only their own', async (t) => {
    const { people } = await readers(['sender1', 'sender2', 'sender3']);
    let answer = (_to: string) => refuse(422, 'validation_error', 'Invalid `from` field.');
    const asked = fakeResend(t, (to) => answer(to));
    await sendSummaries(at(8, 12), 100);
    assert.equal(asked.length, 1, 'stops at once');
    assert.equal(await sentOn(8), 0);

    const wrong = asked[0]!;
    asked.length = 0;
    answer = (to) => (to === wrong ? refuse(422, 'validation_error', 'Invalid `to` field.') : Response.json({ id: '1' }));
    await sendSummaries(at(8, 13), 100);
    assert.deepEqual([...asked].sort(), people.map((u) => u.email).sort());
    await sendSummaries(at(8, 14), 100);
    assert.equal(asked.length, 3, 'the wrong address waits until tomorrow');
});

test('the daily limit counts every email in a UTC day, also west of UTC', async (t) => {
    const { SCHOOL_TIME_ZONE } = env;
    t.after(() => { env.SCHOOL_TIME_ZONE = SCHOOL_TIME_ZONE; });
    env.SCHOOL_TIME_ZONE = 'America/New_York';
    const { tell } = await readers(['west1', 'west2']);
    const asked = fakeResend(t);
    await sendSummaries(at(11, 1), 3); // 20:00 the day before in New York
    assert.equal(asked.length, 2);
    await tell('Second');
    await sendSummaries(at(11, 13), 3); // 08:00, a new day there but not in UTC
    assert.equal(asked.length, 3);
    await sendSummaries(at(11, 14), 3);
    assert.equal(asked.length, 3);
});

test('two servers together stay within the limit', async (t) => {
    await readers(['pair1', 'pair2', 'pair3', 'pair4']);
    const asked = fakeResend(t);
    await Promise.all([sendSummaries(at(13, 12), 2), sendSummaries(at(13, 12), 2)]);
    assert.equal(asked.length, 2);
    assert.equal(await sentOn(13), 2);
});

test('someone whose news keeps being renewed still gets a turn', async (t) => {
    const { cls, people: [busy, other] } = await readers(['busy1', 'other1']);
    await api(busy!.cookie).post('/api/notifications/read', {});
    const { id } = (await api(busy!.cookie).post(`/api/classes/${cls.id}/discussions`, post)).json.data;
    await api(teacher.cookie).post('/api/notifications/read', {});
    await db.update(user).set({ summarySentAt: at(14, 12) }).where(eq(user.id, busy!.id));
    await db.update(user).set({ summarySentAt: at(15, 12) }).where(eq(user.id, other!.id));
    await api(teacher.cookie).post(`/api/discussions/${id}/replies`, { content: 'Newest of all' });
    const asked = fakeResend(t);
    await sendSummaries(at(16, 12), 1);
    assert.deepEqual(asked, [busy!.email]);
    await sendSummaries(at(17, 12), 1);
    assert.deepEqual(asked, [busy!.email, other!.email]);
});

// ---- Open courses ----

const { departments: categories } = await import('../src/db/schema');
const guest = {
    get: (path: string) => call('GET', path),
    post: (path: string) => call('POST', path, { body: {} }),
};

/** A course in the public catalogue with one published lesson. */
const openCourse = async (over: object = {}) => {
    const cls = await makeClass(over);
    const module = await makeModule(cls.id, 'Basics');
    const lesson = await makeLesson(module, 'First', { ...published, content: '<p>SECRET-TEXT</p>', videoUrl: 'https://youtu.be/nykOeWgQcHM' });
    const res = await api(admin.cookie).patch(`/api/classes/${cls.id}`, { published: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return { ...cls, module, lesson };
};
const inCatalogue = async (id: number, query = '') =>
    (await guest.get(`/api/courses?limit=100${query}`)).json.data.some((c: any) => c.id === id);

test('only courses an admin published are public', async () => {
    const cls = await makeClass();
    const path = `/api/classes/${cls.id}`;
    const a = api(admin.cookie);
    assert.equal((await guest.get(`/api/courses/${cls.id}`)).status, 404, 'hidden until published');
    assert.ok(!(await inCatalogue(cls.id)));
    assert.equal((await api(student.cookie).post(`/api/courses/${cls.id}/enrolment`)).status, 404);

    const module = await makeModule(cls.id);
    assert.equal((await a.patch(path, { published: true })).status, 409, 'no lessons');
    const lesson = await makeLesson(module, 'Draft', {});
    assert.equal((await a.patch(path, { published: true })).status, 409, 'only a draft lesson');
    await api(teacher.cookie).patch(`/api/lessons/${lesson}`, published);
    assert.equal((await api(teacher.cookie).patch(path, { published: true })).status, 403);
    const first = (await a.patch(path, { published: true })).json.data.publishedAt;
    assert.equal((await a.patch(path, { published: true })).json.data.publishedAt, first);
    assert.ok(await inCatalogue(cls.id));

    assert.equal((await a.patch(path, { status: 'archived' })).status, 200);
    assert.equal((await guest.get(`/api/courses/${cls.id}`)).status, 404);
    await a.patch(path, { status: 'active', published: false });
    assert.ok(!(await inCatalogue(cls.id)));
});

test('visitors see a course but nothing private in it', async () => {
    const cls = await openCourse({ level: 'advanced', estimatedHours: 12 });
    await makeLesson(cls.module, 'HIDDEN-DRAFT', {});
    await makeModule(cls.id, 'EMPTY-MODULE');
    const res = await guest.get(`/api/courses/${cls.id}`);
    assert.equal(res.status, 200);
    const { data } = res.json;
    assert.deepEqual(data.modules, [{ id: cls.module, title: 'Basics', lessons: [{ id: cls.lesson, title: 'First', hasVideo: true }], quizzes: [] }]);
    assert.deepEqual([data.level, data.estimatedHours, data.lessonCount, data.learnerCount, data.enrolled], ['advanced', 12, 1, 0, false]);
    const everything = JSON.stringify([data, (await guest.get('/api/courses?limit=100')).json]);
    for (const secret of [cls.inviteCode, teacher.id, 'SECRET-TEXT', 'HIDDEN-DRAFT', 'EMPTY-MODULE', 'nykOeWgQcHM']) {
        assert.ok(!everything.includes(secret), secret);
    }
    for (const path of [`/api/lessons/${cls.lesson}`, `/api/classes/${cls.id}`, `/api/classes/${cls.id}/content`]) {
        assert.equal((await guest.get(path)).status, 401, path);
    }
    assert.equal((await guest.post(`/api/courses/${cls.id}/enrolment`)).status, 401);
    assert.equal((await guest.get('/api/courses/abc')).status, 404);
});

test('the catalogue can be searched and filtered', async () => {
    const [dept] = await db.insert(categories).values({ code: `F-${run}`, name: `Filter ${run}` }).returning();
    const subject = (await api(admin.cookie).post('/api/subjects', { name: 'Knots', code: `k-${run}`, departmentId: dept!.id })).json.data;
    const cls = await openCourse({ name: `Sailing ${run}`, subjectId: subject.id, level: 'intermediate' });
    const category = async () => (await guest.get('/api/courses/categories')).json.data.find((c: any) => c.id === dept!.id);
    assert.deepEqual(await category(), { id: dept!.id, name: dept!.name, courseCount: 1 });
    for (const query of [`&search=sailing ${run}`, '&search=knots', `&categoryId=${dept!.id}`, '&level=intermediate']) {
        assert.ok(await inCatalogue(cls.id, query), query);
    }
    for (const query of ['&search=nothing-like-this', '&categoryId=2147483647', '&level=beginner']) {
        assert.ok(!(await inCatalogue(cls.id, query)), query);
    }
    assert.equal((await guest.get('/api/courses?level=expert')).status, 400);
    const { pagination, data } = (await guest.get(`/api/courses?categoryId=${dept!.id}&limit=1`)).json;
    assert.deepEqual([pagination.total, data.length], [1, 1]);
    await api(admin.cookie).patch(`/api/classes/${cls.id}`, { published: false });
    assert.equal(await category(), undefined, 'empty categories are left out');
});

test('anyone can enrol, learn, leave and come back', async () => {
    // Full as a class, which doesn't matter for a course.
    const cls = await openCourse({ capacity: 1 });
    const learners = await Promise.all(['open1', 'open2', 'open3'].map((name) => createUser(name, 'student')));
    const enrol = (u: (typeof learners)[number]) => api(u.cookie).post(`/api/courses/${cls.id}/enrolment`);
    assert.deepEqual((await Promise.all(learners.map(enrol))).map((r) => r.status), [201, 201, 201]);
    const l = api(learners[0]!.cookie);
    assert.equal((await enrol(learners[0]!)).status, 201, 'safe to send twice');
    assert.equal((await enrol(teacher)).status, 403);

    const second = await makeLesson(cls.module, 'Second', published);
    const see = async () => (await l.get(`/api/courses/${cls.id}`)).json.data;
    const next = async () => (await l.get('/api/classes')).json.data.find((c: any) => c.id === cls.id).nextStep;
    assert.deepEqual([(await see()).enrolled, (await see()).learnerCount, await next()], [true, 3, { kind: 'lesson', id: cls.lesson }]);
    assert.equal((await l.get(`/api/lessons/${cls.lesson}`)).status, 200);
    await put(learners[0]!.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    assert.deepEqual([(await see()).completedCount, await next()], [1, { kind: 'lesson', id: second }]);

    // Hiding a course doesn't take it away from people who already started.
    await api(admin.cookie).patch(`/api/classes/${cls.id}`, { published: false });
    assert.equal((await l.get(`/api/lessons/${second}`)).status, 200);
    await api(admin.cookie).patch(`/api/classes/${cls.id}`, { published: true });

    assert.equal((await l.del(`/api/classes/${cls.id}/students/${learners[0]!.id}`)).status, 200);
    assert.equal((await see()).enrolled, false);
    assert.equal((await l.get(`/api/lessons/${cls.lesson}`)).status, 404);
    await enrol(learners[0]!);
    assert.equal((await see()).completedCount, 1, 'progress is kept');
    await put(learners[0]!.cookie, `/api/lessons/${second}/completion`, {});
    assert.equal(await next(), null, 'nothing left');
});

test('admins can run a course themselves', async () => {
    const res = await api(admin.cookie).post('/api/classes', newClass({ capacity: undefined }));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal((await api(admin.cookie).get(`/api/classes/${res.json.data.id}`)).json.data.teacher.id, admin.id);
});

// ---- Course quizzes and completion ----

const makeModuleQuiz = async (moduleId: number, over: object = {}, list: object[] = [MC, TF]) => {
    const t = api(teacher.cookie);
    const res = await t.post(`/api/modules/${moduleId}/quizzes`, { title: 'Check' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const id = res.json.data.id as number;
    const ids: number[] = [];
    for (const q of list) ids.push((await t.post(`/api/quizzes/${id}/questions`, q)).json.data.id);
    const saved = await t.patch(`/api/quizzes/${id}`, { status: 'published', ...over });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    return { id, ids: ids as [number, number] };
};
const learner = async (name: string, classId: number) => {
    const person = await createUser(name, 'student');
    assert.equal((await api(person.cookie).post(`/api/courses/${classId}/enrolment`)).status, 201);
    return { ...person, ...api(person.cookie) };
};
/** Takes a quiz with the given choices, and returns the attempt's id. */
const take = async (cookie: string, quiz: { id: number; ids: number[] }, choices: number[]) => {
    const started = await start(quiz.id, cookie);
    assert.equal(started.status, 201, JSON.stringify(started.json));
    const { id } = started.json.data;
    const answers = quiz.ids.map((questionId, i) => ({ questionId, choice: choices[i] }));
    assert.equal((await api(cookie).post(`/api/attempts/${id}/submit`, { answers })).status, 200);
    return id as number;
};

test('course quiz: fail, wait, try again, pass, and the course is completed', async () => {
    const cls = await openCourse();
    const quiz = await makeModuleQuiz(cls.module);
    const l = await learner('finisher', cls.id);
    const mine = async () => (await l.get('/api/classes')).json.data.find((c: any) => c.id === cls.id);
    const intro = async () => (await l.get(`/api/quizzes/${quiz.id}`)).json.data;

    await put(l.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    let course = await mine();
    assert.deepEqual(
        [course.lessonCount, course.completedCount, course.quizCount, course.passedQuizCount, course.nextStep, course.completedAt],
        [1, 1, 1, 0, { kind: 'quiz', id: quiz.id }, null]
    );

    // 2 of 3 points is 67%, just under the pass mark.
    const failed = await take(l.cookie, quiz, [1, 1]);
    const result = (await l.get(`/api/attempts/${failed}`)).json.data;
    assert.deepEqual([result.passed, result.passMark, result.showAnswers], [false, 70, false]);
    assert.deepEqual(result.lessonsToReview, [{ id: cls.lesson, title: 'First' }]);
    assert.deepEqual(result.questions.map((q: any) => [q.choice, q.awarded, q.correctOption]), [[1, 2, null], [1, 0, null]]);

    const waiting = await intro();
    assert.deepEqual([waiting.passed, waiting.canStart, waiting.attempts[0].passed], [false, false, false]);
    assert.ok(new Date(waiting.retryAt) > new Date());
    const early = await start(quiz.id, l.cookie);
    assert.equal(early.status, 409);
    assert.match(early.json.message, /try again in 10 minutes/);

    await db.update(quizAttempts).set({ submittedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(quizAttempts.id, failed));
    assert.deepEqual([(await intro()).canStart, (await intro()).retryAt], [true, null]);
    const passed = await take(l.cookie, quiz, [1, 0]);
    const good = (await l.get(`/api/attempts/${passed}`)).json.data;
    assert.deepEqual([good.passed, good.showAnswers, good.questions[0].correctOption, good.lessonsToReview], [true, true, 1, []]);
    assert.equal((await l.get(`/api/attempts/${failed}`)).json.data.showAnswers, true, 'older attempts show answers too');

    course = await mine();
    assert.deepEqual([course.passedQuizCount, course.nextStep], [1, null]);
    assert.ok(course.completedAt);
    assert.equal((await l.get(`/api/courses/${cls.id}`)).json.data.completedAt, course.completedAt);
    assert.equal((await l.get(`/api/classes/${cls.id}/content`)).json.data.completedAt, course.completedAt);
    const [row] = (await api(teacher.cookie).get(`/api/classes/${cls.id}/students`)).json.data;
    assert.deepEqual([row.passedQuizCount, row.completedAt], [1, course.completedAt]);

    // Later changes to the course, or leaving and coming back, don't take it away.
    const extra = await makeLesson(cls.module, 'Extra', published);
    assert.deepEqual([(await mine()).completedAt, (await mine()).nextStep], [course.completedAt, { kind: 'lesson', id: extra }]);
    await l.del(`/api/classes/${cls.id}/students/${l.id}`);
    await l.post(`/api/courses/${cls.id}/enrolment`);
    assert.equal((await mine()).completedAt, course.completedAt);
});

test('a course is only completed when everything is done, in any order', async () => {
    const cls = await openCourse();
    const [one, two] = [await makeModuleQuiz(cls.module), await makeModuleQuiz(cls.module)];
    await makeModuleQuiz(cls.module, { status: 'draft' });
    await makeQuiz(cls.id);
    const [a, b] = [await learner('order-a', cls.id), await learner('order-b', cls.id)];
    const done = async (l: typeof a) => Boolean((await l.get(`/api/classes/${cls.id}/content`)).json.data.completedAt);

    await take(a.cookie, one, [1, 0]);
    await take(a.cookie, two, [1, 0]);
    assert.equal(await done(a), false, 'the lesson is missing');
    await put(a.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    assert.equal(await done(a), true, 'drafts and quizzes outside a module are not needed');
    assert.equal(await done(b), false, 'only for the person who did it');

    // Someone who only had a removed quiz left is finished as well.
    await put(b.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    await take(b.cookie, one, [1, 0]);
    assert.equal(await done(b), false);
    await api(teacher.cookie).del(`/api/quizzes/${two.id}`);
    assert.equal(await done(b), true);
});

test('running out of time counts what was saved, also for passing', async () => {
    const cls = await openCourse();
    const quiz = await makeModuleQuiz(cls.module, { timeLimitMinutes: 5 });
    const l = await learner('slow', cls.id);
    await put(l.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    const { id } = (await start(quiz.id, l.cookie)).json.data;
    await l.patch(`/api/attempts/${id}/answers`, { answers: [{ questionId: quiz.ids[0], choice: 1 }, { questionId: quiz.ids[1], choice: 0 }] });
    const course = async () => (await l.get(`/api/classes/${cls.id}`)).json.data;
    assert.equal((await course()).passedQuizCount, 0, 'not while it is still being taken');
    await db.update(quizAttempts).set({ deadline: new Date(Date.now() - 60_000) }).where(eq(quizAttempts.id, id));
    assert.equal((await course()).passedQuizCount, 1);
    await l.post(`/api/attempts/${id}/submit`);
    assert.ok((await course()).completedAt);
});

test('course quizzes can always be passed, and only staff manage them', async () => {
    const cls = await openCourse();
    const quiz = await makeModuleQuiz(cls.module);
    const t = api(teacher.cookie);
    for (const change of [{ maxAttempts: 3 }, { closesAt: inDays(1) }]) {
        assert.equal((await t.patch(`/api/quizzes/${quiz.id}`, change)).status, 409, JSON.stringify(change));
    }
    assert.equal((await t.patch(`/api/quizzes/${quiz.id}`, { maxAttempts: null, closesAt: null, passMark: 80, retryWaitMinutes: 0 })).status, 200);
    for (const change of [{ passMark: 0 }, { passMark: 101 }, { retryWaitMinutes: -1 }]) {
        assert.equal((await t.patch(`/api/quizzes/${quiz.id}`, change)).status, 400, JSON.stringify(change));
    }
    assert.equal((await t.post(`/api/quizzes/${quiz.id}/questions`, SHORT)).status, 409);
    assert.equal((await t.patch(`/api/questions/${quiz.ids[0]}`, SHORT)).status, 409);
    const banked = (await t.post('/api/questions', SHORT)).json.data.id;
    assert.equal((await t.post(`/api/quizzes/${quiz.id}/questions/from-bank`, { ids: [banked] })).status, 409);

    const l = await learner('quiz-visitor', cls.id);
    assert.equal((await l.post(`/api/modules/${cls.module}/quizzes`, { title: 'Mine' })).status, 403);
    const other = await createUser('quiz-teacher', 'teacher');
    assert.equal((await api(other.cookie).post(`/api/modules/${cls.module}/quizzes`, { title: 'Mine' })).status, 404);

    // No wait: straight to the next attempt.
    await take(l.cookie, quiz, [0, 0]);
    await take(l.cookie, quiz, [0, 0]);

    // Visitors see that there's a quiz, but no questions.
    const page = (await guest.get(`/api/courses/${cls.id}`)).json.data;
    assert.deepEqual([page.quizCount, page.modules[0].quizzes], [1, [{ id: quiz.id, title: 'Check' }]]);
    assert.equal((await guest.get(`/api/quizzes/${quiz.id}`)).status, 401);

    // Removing the module removes its quiz, and the news about it.
    const about = async () => (await l.get('/api/notifications')).json.data.filter((n: any) => n.kind === 'quiz').length;
    await t.patch(`/api/quizzes/${quiz.id}`, { status: 'draft' });
    await makeModuleQuiz(cls.module);
    assert.equal(await about(), 1);
    assert.equal((await t.del(`/api/modules/${cls.module}`)).status, 200);
    assert.equal(await about(), 0);
    assert.equal((await t.get(`/api/quizzes/${quiz.id}`)).status, 404);
});

// ---- Certificates ----

test('certificate: earned once, emailed, public, and unchanged when the course changes', async () => {
    const cls = await openCourse({ name: 'Knots 101' });
    const l = await learner('graduate', cls.id);
    const complete = () => put(l.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    const mine = async () => (await l.get('/api/certificates')).json.data;
    assert.deepEqual(await mine(), []);

    // Sent twice at the same time, it's still one certificate and one email.
    await Promise.all([complete(), complete()]);
    const [cert, ...rest] = await mine();
    assert.equal(rest.length, 0);
    assert.match(cert.code, /^LW(-[A-HJKMNP-Z2-9]{4}){3}$/);
    assert.deepEqual([cert.learnerName, cert.courseName, cert.revokedAt, cert.email], ['graduate', 'Knots 101', null, undefined]);
    assert.ok(lastLink(l.email, 'Your certificate').endsWith(`/certificates/${cert.code}`));
    assert.equal(emails.filter((m) => m.includes(`To: ${l.email}`) && m.includes('Your certificate')).length, 1);
    assert.equal((await l.get(`/api/classes/${cls.id}/content`)).json.data.certificateCode, cert.code);
    assert.equal((await l.get(`/api/classes/${cls.id}`)).json.data.certificateCode, cert.code);

    const path = `/api/certificates/${cert.code}`;
    const seen = (await guest.get(path)).json.data;
    assert.deepEqual(seen, {
        id: cert.code, code: cert.code, revokedAt: null, learnerName: 'graduate', courseName: 'Knots 101',
        issuedAt: cert.issuedAt, isMine: false,
    }, 'nothing private, such as an email address');
    assert.equal((await l.get(path)).json.data.isMine, true);
    assert.equal((await guest.get(`/api/certificates/${cert.code.toLowerCase()}`)).status, 200, 'typed in small letters');
    for (const wrong of ['LW-AAAA-AAAA-AAAA', 'nonsense', '%00', '1']) {
        assert.equal((await guest.get(`/api/certificates/${wrong}`)).status, 404, wrong);
    }

    // Renaming the account or the course, leaving, and deleting the course change nothing.
    await db.update(user).set({ name: 'Someone Else' }).where(eq(user.id, l.id));
    await api(admin.cookie).patch(`/api/classes/${cls.id}`, { name: 'Ropes' });
    await l.get(`/api/classes/${cls.id}/content`);
    await l.del(`/api/classes/${cls.id}/students/${l.id}`);
    assert.equal((await api(admin.cookie).del(`/api/classes/${cls.id}`)).status, 200);
    assert.deepEqual((await guest.get(path)).json.data, seen);
    assert.equal((await mine()).length, 1);

    const pdf = await fetch(`${base}${path}/pdf`);
    assert.deepEqual([pdf.status, pdf.headers.get('content-type')], [200, 'application/pdf']);
    assert.match(pdf.headers.get('content-disposition')!, new RegExp(`attachment; filename="LearnWise-${cert.code}.pdf"`));
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

    // A deleted account takes its certificates with it.
    assert.equal((await api(admin.cookie).del(`/api/users/${l.id}`)).status, 200);
    assert.equal((await guest.get(path)).status, 404);
});

test('certificates: only admins cancel, bring back and correct them', async () => {
    const cls = await openCourse();
    const l = await learner('cancelled', cls.id);
    const other = await learner('curious', cls.id);
    await put(l.cookie, `/api/lessons/${cls.lesson}/completion`, {});
    const { code } = (await l.get('/api/certificates')).json.data[0];
    const path = `/api/certificates/${code}`;
    const a = api(admin.cookie);

    assert.deepEqual((await other.get('/api/certificates')).json.data, [], 'only your own');
    assert.equal((await guest.get('/api/certificates')).status, 401);
    assert.equal((await api(teacher.cookie).get('/api/certificates')).status, 403);
    for (const who of [l, api(teacher.cookie)]) assert.equal((await who.patch(path, { learnerName: 'Dr Fake' })).status, 403);
    assert.equal((await call('PATCH', path, { body: { revoked: false } })).status, 401);
    const found = (await a.get(`/api/certificates?search=${code}`)).json;
    assert.deepEqual([found.pagination.total, found.data[0].email], [1, l.email]);

    assert.equal((await a.patch(path, {})).status, 400);
    assert.equal((await a.patch(path, { learnerName: 'x' })).status, 400);
    assert.equal((await a.patch(path, { learnerName: 'Correct Name' })).status, 200);
    assert.equal((await guest.get(path)).json.data.learnerName, 'Correct Name');

    const cancelledAt = (await a.patch(path, { revoked: true })).json.data.revokedAt;
    assert.equal((await a.patch(path, { revoked: true })).json.data.revokedAt, cancelledAt);
    assert.deepEqual((await guest.get(path)).json.data, { id: code, code, revokedAt: cancelledAt });
    assert.equal((await guest.get(`${path}/pdf`)).status, 410);
    // Opening the course again doesn't give them a new one.
    const content = (await l.get(`/api/classes/${cls.id}/content`)).json.data;
    assert.ok(content.completedAt);
    assert.equal(content.certificateCode, null);
    assert.equal((await l.get('/api/certificates')).json.data.length, 1);

    assert.equal((await a.patch(path, { revoked: false })).json.data.revokedAt, null);
    assert.equal((await guest.get(`${path}/pdf`)).status, 200);
});

test('people who completed a course before certificates existed get theirs on their next visit', async () => {
    const cls = await openCourse();
    const l = await learner('early-bird', cls.id);
    const { courseCompletions } = await import('../src/db/schema');
    await db.insert(courseCompletions).values({ classId: cls.id, studentId: l.id });
    assert.ok((await l.get(`/api/classes/${cls.id}/content`)).json.data.certificateCode, 'also with a newer lesson left to do');
});

// ---- The whole journey ----

test('from visitor to certificate, following "Continue learning" all the way', async () => {
    // An admin builds a course: two modules, each with a lesson and a quiz.
    const a = api(admin.cookie);
    const created = async (path: string, body: object) => {
        const res = await a.post(path, body);
        assert.equal(res.status, 201, `${path} ${JSON.stringify(res.json)}`);
        return res.json.data.id as number;
    };
    const course = await created('/api/classes', newClass({ name: `Sailing ${run}` }));
    const expected: { kind: string; id: number }[] = [];
    for (const title of ['Basics', 'Next steps']) {
        const module = await created(`/api/classes/${course}/modules`, { title });
        const lesson = await created(`/api/modules/${module}/lessons`, { title: `${title} lesson` });
        assert.equal((await a.patch(`/api/lessons/${lesson}`, published)).status, 200);
        const quiz = await created(`/api/modules/${module}/quizzes`, { title: `${title} quiz` });
        await created(`/api/quizzes/${quiz}/questions`, MC);
        await created(`/api/quizzes/${quiz}/questions`, TF);
        assert.equal((await a.patch(`/api/quizzes/${quiz}`, published)).status, 200);
        expected.push({ kind: 'lesson', id: lesson }, { kind: 'quiz', id: quiz });
    }
    assert.equal((await a.patch(`/api/classes/${course}`, { published: true })).status, 200);

    // A visitor finds it, but needs an account to go further.
    assert.ok(await inCatalogue(course, `&search=Sailing ${run}`));
    assert.equal((await guest.post(`/api/courses/${course}/enrolment`)).status, 401);
    const { email } = await signUp('journey');
    const early = await call('POST', '/api/auth/sign-in/email', { body: { email, password: PASSWORD } });
    assert.equal(early.status, 403, 'the email address has to be verified first');
    const { cookie } = await call('GET', lastLink(email, 'verify-email'));
    const l = api(cookie);
    assert.equal((await l.get(`/api/lessons/${expected[0]!.id}`)).status, 404, 'not enrolled yet');
    assert.equal((await l.post(`/api/courses/${course}/enrolment`)).status, 201);

    // They always do the next step, failing each quiz once.
    const mine = async () => (await l.get(`/api/classes/${course}`)).json.data;
    const visited: { kind: string; id: number }[] = [];
    for (let step = (await mine()).nextStep; step; step = (await mine()).nextStep) {
        assert.ok(visited.length < expected.length, 'stuck on the same step');
        assert.deepEqual((await l.get('/api/certificates')).json.data, [], 'no certificate before the end');
        visited.push(step);
        if (step.kind === 'lesson') {
            assert.equal((await l.get(`/api/lessons/${step.id}`)).status, 200);
            assert.equal((await put(cookie, `/api/lessons/${step.id}/completion`, {})).status, 200);
            continue;
        }
        const attempt = async (right: boolean) => {
            const { id } = (await start(step.id, cookie)).json.data;
            const { questions } = (await l.get(`/api/attempts/${id}`)).json.data;
            const answers = questions.map((q: any) => {
                const correct = q.type === 'true_false' ? TF.correctOption : MC.correctOption;
                return { questionId: q.id, choice: right ? correct : 1 - correct };
            });
            assert.equal((await l.post(`/api/attempts/${id}/submit`, { answers })).status, 200);
            return { id, passed: (await l.get(`/api/attempts/${id}`)).json.data.passed };
        };
        const failed = await attempt(false);
        assert.equal(failed.passed, false);
        assert.deepEqual((await mine()).nextStep, step, 'a failed quiz stays the next step');
        assert.equal((await start(step.id, cookie)).status, 409, 'they have to wait');
        await db.update(quizAttempts).set({ submittedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(quizAttempts.id, failed.id));
        assert.equal((await attempt(true)).passed, true);
    }
    assert.deepEqual(visited, expected);

    // The course is completed, and a stranger can check the emailed certificate.
    const done = await mine();
    assert.ok(done.completedAt);
    assert.deepEqual([done.completedCount, done.passedQuizCount], [2, 2]);
    const code = lastLink(email, 'Your certificate').split('/').at(-1);
    assert.equal(done.certificateCode, code);
    const seen = (await guest.get(`/api/certificates/${code}`)).json.data;
    assert.deepEqual([seen.learnerName, seen.courseName, seen.revokedAt], ['journey', `Sailing ${run}`, null]);
});
