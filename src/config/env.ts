import 'dotenv/config';
import { z } from 'zod';

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

// Lets Arcjet accept localhost requests, which have no public IP address.
if (!isProduction) process.env.ARCJET_ENV ??= 'development';

// Treat `KEY=` in .env the same as a missing key.
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

/** The token is base64-encoded JSON. The older "sk_live_..." secret keys don't work any more. */
const isUploadThingToken = (value: string) => {
    try {
        const token = JSON.parse(Buffer.from(value, 'base64').toString());
        return Boolean(token.apiKey && token.appId && token.regions?.length);
    } catch {
        return false;
    }
};

const envSchema = z
    .object({
        NODE_ENV: z.string().default('development'),
        PORT: z.coerce.number().int().positive().default(8000),
        DATABASE_URL: z.string().min(1, 'is required'),
        FRONTEND_URL: z.url('must be a URL such as http://localhost:5173'),
        BETTER_AUTH_SECRET: z.string().min(32, 'must be at least 32 characters (openssl rand -base64 32)'),
        BETTER_AUTH_URL: z.url().default('http://localhost:8000'),
        ARCJET_KEY: isTest ? optional : z.string().min(1, 'is required'),
        // Email goes through Resend if its key is set, otherwise through SMTP.
        RESEND_API_KEY: optional,
        SMTP_URL: optional,
        EMAIL_FROM: optional,
        // Without it, lesson files are kept in ./uploads (development only) and banners are off.
        UPLOADTHING_TOKEN: z.preprocess(
            (v) => (v === '' ? undefined : v),
            z.string().refine(isUploadThingToken, 'copy the whole token from the UploadThing dashboard, under API Keys').optional()
        ),
    })
    .refine((env) => !isProduction || env.RESEND_API_KEY || env.SMTP_URL, {
        path: ['RESEND_API_KEY'],
        message: 'set this or SMTP_URL in production, otherwise nobody can verify their email',
    })
    .refine((env) => !env.SMTP_URL || env.RESEND_API_KEY || env.EMAIL_FROM, {
        path: ['EMAIL_FROM'],
        message: 'is required with SMTP_URL: use an address your email provider has verified',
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
    // Resend's shared test sender. It only delivers to the Resend account owner.
    EMAIL_FROM: parsed.data.EMAIL_FROM ?? 'LearnWise <onboarding@resend.dev>',
    isProduction,
    isTest,
};
