import 'dotenv/config';
import { z } from 'zod';

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

// Lets Arcjet accept localhost requests, which have no public IP address.
if (!isProduction) process.env.ARCJET_ENV ??= 'development';

// Treat `KEY=` in .env the same as a missing key.
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const envSchema = z
    .object({
        NODE_ENV: z.string().default('development'),
        PORT: z.coerce.number().int().positive().default(8000),
        DATABASE_URL: z.string().min(1, 'is required'),
        FRONTEND_URL: z.url('must be a URL such as http://localhost:5173'),
        BETTER_AUTH_SECRET: z.string().min(32, 'must be at least 32 characters (openssl rand -base64 32)'),
        BETTER_AUTH_URL: z.url().default('http://localhost:8000'),
        ARCJET_KEY: isTest ? optional : z.string().min(1, 'is required'),
        SMTP_URL: optional,
        EMAIL_FROM: z.string().default('LearnWise <no-reply@learnwise.local>'),
    })
    .refine((env) => !isProduction || env.SMTP_URL, {
        path: ['SMTP_URL'],
        message: 'is required in production, otherwise nobody can verify their email',
    });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment. Check your .env file:\n${problems.join('\n')}`);
}

export const env = {
    ...parsed.data,
    // The browser sends an Origin without a trailing slash, so ours can't have one either.
    FRONTEND_URL: parsed.data.FRONTEND_URL.replace(/\/+$/, ''),
    isProduction,
    isTest,
};
