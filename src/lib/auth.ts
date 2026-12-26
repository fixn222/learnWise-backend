import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { env } from "../config/env";
import { db } from "../db";
import * as schema from "../db/schema/auth";
import { sendInBackground } from "./email";

export const auth = betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [env.FRONTEND_URL],
    database: drizzleAdapter(db, {
        provider: "pg",
        schema
    }),
    emailAndPassword: {
        enabled: true,
        requireEmailVerification: true,
        revokeSessionsOnPasswordReset: true,
        sendResetPassword: async ({ user, url }) => {
            sendInBackground({
                to: user.email,
                subject: 'Reset your LearnWise password',
                intro: `Hi ${user.name}, use the link below to choose a new password. It expires in one hour.`,
                action: 'Reset password',
                url,
            });
        },
    },
    emailVerification: {
        sendOnSignUp: true,
        sendOnSignIn: true,
        autoSignInAfterVerification: true,
        sendVerificationEmail: async ({ user, token }) => {
            // Built here so the link always returns to the frontend, whichever request triggered it.
            const url = new URL('/api/auth/verify-email', env.BETTER_AUTH_URL);
            url.searchParams.set('token', token);
            url.searchParams.set('callbackURL', `${env.FRONTEND_URL}/verify-email`);

            sendInBackground({
                to: user.email,
                subject: 'Verify your LearnWise email',
                intro: `Welcome to LearnWise, ${user.name}! Confirm your email address to finish signing up.`,
                action: 'Verify email',
                url: url.toString(),
            });
        },
    },
    user: {
        additionalFields: {
            // input: false means clients can never choose their own role.
            role: {
                type: ['student', 'teacher', 'admin'], required: true, defaultValue: 'student', input: false
            },
            imageCldPubId: {
                type: 'string', required: false, input: true
            }
        }
    }
});
