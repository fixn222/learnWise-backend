// Needs a disposable Postgres database: TEST_DATABASE_URL=postgresql://... npm test
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { access, rm } from 'node:fs/promises';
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
