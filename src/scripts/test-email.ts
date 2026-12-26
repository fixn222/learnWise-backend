// Checks the email settings in .env: npm run email:test -- you@example.com
import { env } from '../config/env';
import { emailProvider, sendLinkEmail } from '../lib/email';

const to = process.argv[2];

if (!to) {
    console.error('Usage: npm run email:test -- <your email>');
    process.exitCode = 1;
} else if (!emailProvider) {
    console.error('No email provider set. Add RESEND_API_KEY or SMTP_URL to .env.');
    process.exitCode = 1;
} else {
    try {
        await sendLinkEmail({
            to,
            subject: 'LearnWise email works',
            intro: 'This is a test message. Your email settings are correct.',
            action: 'Open LearnWise',
            url: env.FRONTEND_URL,
        });
        console.log(`${emailProvider} accepted the email to ${to}, sent from ${env.EMAIL_FROM}. Check the inbox and spam folder.`);
    } catch (e) {
        console.error((e as Error).message);
        process.exitCode = 1;
    }
}
