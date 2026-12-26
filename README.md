# LearnWise backend

Express 5, Drizzle ORM (Postgres), Better Auth and Arcjet.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. `npm run db:migrate`
4. `npm run db:seed` (optional) adds demo data and accounts. It refuses to run in production.
5. `npm run dev`

Without `SMTP_URL`, verification and password-reset links are printed in the terminal.

## Roles

Everyone signs up as a student. To make the first admin, sign up in the app, then run:

    npm run user:role -- you@example.com admin

After that, admins change roles with `PATCH /api/users/:id` and `{ "role": "teacher" }`.

## API

Errors are always `{ error, message, details? }`.

| Route | Who |
|---|---|
| `GET /api/health` | anyone |
| `/api/auth/*` | anyone (Better Auth) |
| `GET /api/subjects` | signed in |
| `POST /api/classes` | admin, teacher |
| `GET /api/users`, `PATCH /api/users/:id` | admin |

## Tests

Tests write to the database, so give them a disposable one:

    TEST_DATABASE_URL=postgresql://postgres:test@localhost:5432/learnwise_test npm test
