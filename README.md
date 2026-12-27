# LearnWise backend

Express 5, Drizzle ORM (Postgres), Better Auth and Arcjet.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. `npm run db:migrate`
4. `npm run db:seed` (optional) adds demo data and accounts. It refuses to run in production.
5. `npm run dev`

## Email

Verification and password-reset emails are sent with Resend (`RESEND_API_KEY`) or any
SMTP provider (`SMTP_URL`); see `.env.example`. With neither, links are printed in the terminal.

Check your setup with:

    npm run email:test -- you@example.com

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

## Roles

Everyone signs up as a student. To make the first admin, sign up in the app, then run:

    npm run user:role -- you@example.com admin

After that, admins invite people and change roles on the Users page.

## API

Errors are always `{ error, message, details? }`.

| Route | Who |
|---|---|
| `GET /api/health` | anyone |
| `/api/auth/*` | anyone (Better Auth) |
| `GET /api/departments`, `GET /api/subjects` (and `/:id`) | signed in |
| `POST`, `PATCH`, `DELETE` on departments and subjects | admin |
| `GET /api/classes` (and `/:id`) | admins see all, teachers their own, students the ones they joined |
| `POST /api/classes`, `PATCH /api/classes/:id` | admin, or the class's teacher |
| `DELETE /api/classes/:id` | admin |
| `POST /api/classes/join` with `{ inviteCode }` | student |
| `POST /api/classes/:id/invite-code` (replace the code) | admin, or the class's teacher |
| `GET /api/classes/:id/students` | admin, or the class's teacher |
| `DELETE /api/classes/:id/students/:studentId` | admin, the class's teacher, or that student |
| `POST /api/classes/banner` (PNG, JPG or WebP up to 5 MB, returns its `url`) | admin, teacher |
| `GET /api/classes/:id/content` (modules and lessons) | people in the class; students see published lessons only |
| `POST /api/classes/:id/modules`, `PATCH` and `DELETE /api/modules/:id` | admin, or the class's teacher |
| `POST /api/modules/:id/lessons`, `PATCH` and `DELETE /api/lessons/:id` | admin, or the class's teacher |
| `PUT /api/classes/:id/modules/order`, `PUT /api/modules/:id/lessons/order` with `{ ids }` | admin, or the class's teacher |
| `GET /api/lessons/:id`, `GET /api/files/:id` | people in the class; students need the lesson to be published |
| `POST /api/lessons/:id/files`, `DELETE /api/files/:id` | admin, or the class's teacher |
| `PUT` and `DELETE /api/lessons/:id/completion` | student in the class |
| `/api/users` (list, invite, edit, delete) | admin |

## Tests

Tests write to the database, so give them a disposable one:

    TEST_DATABASE_URL=postgresql://postgres:test@localhost:5432/learnwise_test npm test
