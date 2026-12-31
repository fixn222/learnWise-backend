# LearnWise backend

Express 5, Drizzle ORM (Postgres), Better Auth and Arcjet.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. `npm run db:migrate`
4. `npm run db:seed` (optional) adds demo data and accounts. It refuses to run in production.
5. `npm run dev`

## Email

Verification and password-reset emails are sent with [Resend](https://resend.com). Set
`RESEND_API_KEY` in `.env`; without it, links are printed in the terminal. To email anyone other
than yourself, verify a domain in Resend and set `EMAIL_FROM` to an address on it.

Check your setup with:

    npm run email:test -- you@example.com

## Courses

A course is a class that an admin has published. Anyone can see its description and lesson titles, and
anyone with an account can enrol. Lessons, files and quizzes still need enrolment. Hiding a course takes
it out of the catalogue, but people who already joined keep it.

## Lesson files

Teachers can attach PDFs, images, Office files, text files and zips up to 10 MB. Files are only
served through this API, which checks that the person is in the class.

Set `UPLOADTHING_TOKEN` (UploadThing dashboard, under API Keys) to store them in UploadThing.
Without it they go in `./uploads`, which only works in development, and banners can't be uploaded.

UploadThing's free plan has no private files: anyone who has a file's address can open it. The
address is random and this API never shows it to anyone, so keep it out of responses and logs.
Leave the app's access setting on public, because class banners need it.

To upload a file, send its bytes as `application/octet-stream` with the URL-encoded name in an
`X-File-Name` header.

## Quizzes and grades

- The server keeps the time. An attempt ends when it's handed in or its deadline passes, with 15
  seconds of slack for slow connections.
- Scores are worked out from the answers each time and never stored, so correcting a question
  re-marks everyone. The best attempt counts.
- Students see correct answers once the quiz closes or, if it has no closing time, when they have
  no attempts left.
- Averages only count work that has been graded, weighted by points.

## Notifications

Publishing work, grading, announcements and discussions save a notification in the same transaction.
While the API runs, a job every hour reminds students of work due within 36 hours and emails each
person at most one summary a day of what they haven't read. Everyone can turn that email off.

`SUMMARY_DAILY_LIMIT` (70 by default) keeps the rest of Resend's free 100 emails a day for sign-ups
and password resets. It counts emails per UTC day, like Resend does. Whoever was emailed longest ago
goes first. `SUMMARY_HOUR` and `SCHOOL_TIME_ZONE` (a name such as `Europe/London`, not an offset) set
when summaries go out. If the server is asleep at that hour, they go out when
it next wakes up.

## Roles

Everyone signs up as a student. To make the first admin, sign up in the app, then run:

    npm run user:role -- you@example.com admin

After that, admins invite people and change roles on the Users page.

## Finishing a course

A learner finishes a course by completing every published lesson and passing every published quiz that
is inside a module. That's saved once in `course_completions` and never taken back, so lessons added
later don't undo it.

Quizzes in a module are marked automatically, so they can't have short answers, and they never close or
run out of attempts. The pass mark is 70% and the wait between attempts 10 minutes, unless changed.
Learners see which answers were wrong straight away, and the correct ones once they've passed.

They also get a badge and a certificate, and an email about it. A certificate keeps the names it was
given with, so it stays the same when the course is changed or deleted. Anyone with its number can check
it at `/certificates/<number>` in the app. Admins can cancel one, bring it back, or correct the name.
Certificates are made as PDF when someone downloads them; nothing is stored.

`npm run db:demo-quizzes` adds a quiz to each module of the four demo courses. It's safe to run again.

## API

Errors are always `{ error, message, details? }`.

| Route | Who |
|---|---|
| `GET /api/health` | anyone |
| `/api/auth/*` | anyone (Better Auth) |
| `GET /api/departments`, `GET /api/subjects` (and `/:id`) | signed in |
| `POST`, `PATCH`, `DELETE` on departments and subjects | admin |
| `GET /api/courses` (with `search`, `categoryId`, `level`), `/api/courses/categories`, `/api/courses/:id` | anyone; only published courses |
| `POST /api/courses/:id/enrolment` | student |
| `GET /api/certificates` | students get their own, admins all |
| `GET /api/certificates/:code` (and `/pdf`) | anyone with the number |
| `PATCH /api/certificates/:code` with `{ revoked }` or `{ learnerName }` | admin |
| `PATCH /api/classes/:id` with `{ published }` (adds to or removes from the catalogue) | admin |
| `GET /api/classes` (and `/:id`) | admins see all, teachers their own, students the ones they joined |
| `POST /api/classes`, `PATCH /api/classes/:id` | admin, or the class's teacher |
| `DELETE /api/classes/:id` | admin |
| `POST /api/classes/join` with `{ inviteCode }` | student |
| `POST /api/classes/:id/invite-code` (replace the code) | admin, or the class's teacher |
| `GET /api/classes/:id/students` | admin, or the class's teacher |
| `DELETE /api/classes/:id/students/:studentId` | admin, the class's teacher, or that student |
| `POST /api/classes/banner` (PNG, JPG or WebP up to 5 MB, returns its `url`) | admin, teacher |
| `GET /api/classes/:id/content` (modules, lessons and their quizzes) | people in the class; students see published lessons only |
| `POST /api/classes/:id/modules`, `PATCH` and `DELETE /api/modules/:id` | admin, or the class's teacher |
| `POST /api/modules/:id/lessons`, `PATCH` and `DELETE /api/lessons/:id` | admin, or the class's teacher |
| `PUT /api/classes/:id/modules/order`, `PUT /api/modules/:id/lessons/order` with `{ ids }` | admin, or the class's teacher |
| `GET /api/lessons/:id`, `GET /api/files/:id` | people in the class; students need the lesson to be published |
| `POST /api/lessons/:id/files`, `DELETE /api/files/:id` | admin, or the class's teacher |
| `PUT` and `DELETE /api/lessons/:id/completion` | student in the class |
| `GET /api/classes/:id/coursework` (assignments and quizzes) | people in the class; students see their own status |
| `POST /api/classes/:id/assignments`, `PATCH` and `DELETE /api/assignments/:id` | admin, or the class's teacher |
| `GET /api/assignments/:id`, `GET /api/assignment-files/:id` | people in the class, once published |
| `POST /api/assignments/:id/files`, `DELETE /api/assignment-files/:id` | admin, or the class's teacher |
| `PATCH /api/assignments/:id/submission` with `{ content, handIn }`, `POST .../submission/take-back` | student in the class |
| `POST /api/assignments/:id/submission/files`, `DELETE /api/submission-files/:id` | student, until handed in |
| `GET /api/submission-files/:id` | that student, and staff once it's handed in |
| `GET /api/assignments/:id/submissions`, `PATCH /api/assignments/:id/grades/:studentId` | admin, or the class's teacher |
| `POST /api/classes/:id/quizzes`, `PATCH` and `DELETE /api/quizzes/:id` | admin, or the class's teacher |
| `POST /api/modules/:id/quizzes` (learners must pass these to finish the course) | admin, or the class's teacher |
| `GET /api/quizzes/:id` | people in the class; only staff get the questions |
| `POST /api/quizzes/:id/questions` (and `/order`, `/from-bank`), `PATCH` and `DELETE /api/questions/:id` | admin, or the class's teacher |
| `GET` and `POST /api/questions`, `POST /api/questions/:id/copy-to-bank` (own question bank) | admin, teacher |
| `POST /api/quizzes/:id/attempts`, `PATCH /api/attempts/:id/answers`, `POST /api/attempts/:id/submit` | student in the class |
| `GET /api/attempts/:id` | that student, and staff once it's finished |
| `GET /api/quizzes/:id/attempts`, `PATCH /api/attempts/:id/marks`, `DELETE /api/attempts/:id` | admin, or the class's teacher |
| `GET /api/classes/:id/grades` | staff get the whole class, students only themselves |
| `GET /api/classes/:id/grades.csv` | admin, or the class's teacher |
| `GET /api/classes/:id/announcements` | people in the class |
| `POST /api/classes/:id/announcements`, `PATCH` and `DELETE /api/announcements/:id` | admin, or the class's teacher |
| `GET` and `POST /api/classes/:id/discussions`, `GET /api/discussions/:id` | people in the class |
| `GET` and `POST /api/discussions/:id/replies` | people in the class; students can't post once it's locked |
| `PATCH /api/discussions/:id`, `PATCH /api/replies/:id` | the author; staff can also set `locked` on a discussion |
| `DELETE /api/discussions/:id`, `DELETE /api/replies/:id` | the author, or the class's staff; students can't delete a discussion with replies |
| `GET /api/notifications` (and `/unread`), `POST /api/notifications/read` with `{ ids }`, or `{}` for all | signed in, own only |
| `GET` and `PATCH /api/settings/notifications` with `{ emailSummary }` | signed in, own only |
| `GET /api/calendar/:month` such as `2026-12` | signed in; deadlines and lesson times of your classes |
| `/api/users` (list, invite, edit, delete) | admin |

## Tests

Tests write to the database, so give them a disposable one:

    TEST_DATABASE_URL=postgresql://postgres:test@localhost:5432/learnwise_test npm test
