import express from 'express';
import cors from 'cors';
import { toNodeHandler } from 'better-auth/node';
import { env } from './config/env';
import { auth } from './lib/auth';
import { loadUser, requireRole } from './middleware/auth';
import { errorHandler, notFound } from './middleware/errors';
import securityMiddleware from './middleware/security';
import departmentsRouter from './routes/departments.route';
import subjectRouter from './routes/subjects.route';
import usersRouter from './routes/users.route';
import classesRouter from './routes/classes.route';
import coursesRouter from './routes/courses.route';
import certificatesRouter from './routes/certificates.route';
import assignmentsRouter from './routes/assignments.route';
import gradesRouter from './routes/grades.route';
import calendarRouter from './routes/calendar.route';
import communicationRouter from './routes/communication.route';
import notificationsRouter from './routes/notifications.route';
import lessonsRouter from './routes/lessons.route';
import quizzesRouter from './routes/quizzes.route';

const app = express();
app.disable('x-powered-by');

app.use(cors({
    origin: env.FRONTEND_URL,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: true,
}));

app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
});

// Must stay above express.json(): Better Auth reads the raw request body itself.
app.all('/api/auth/*splat', toNodeHandler(auth));

app.use(loadUser);
app.use(securityMiddleware);
// Long lessons don't fit in the default 100 KB.
app.use(express.json({ limit: '1mb' }));

// Open to everyone, signed in or not. The security middleware above limits how often.
app.use('/api/courses', coursesRouter);
app.use('/api/certificates', certificatesRouter);

app.use('/api/departments', requireRole(), departmentsRouter);
app.use('/api/subjects', requireRole(), subjectRouter);
app.use('/api/users', usersRouter);
app.use('/api/classes', requireRole(), classesRouter);
app.use(
    '/api', requireRole(),
    lessonsRouter, assignmentsRouter, quizzesRouter, gradesRouter,
    communicationRouter, notificationsRouter, calendarRouter
);

app.use(notFound);
app.use(errorHandler);

export default app;
