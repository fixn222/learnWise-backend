import nodemailer from 'nodemailer';
import { env } from '../config/env';

const transport = env.SMTP_URL ? nodemailer.createTransport(env.SMTP_URL) : null;

type LinkEmail = { to: string; subject: string; intro: string; action: string; url: string };

const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const sendLinkEmail = async ({ to, subject, intro, action, url }: LinkEmail) => {
    if (!transport) {
        // Development only: env.ts requires SMTP_URL in production.
        console.log(`\n[email] To: ${to}\n[email] ${subject}\n[email] ${url}\n`);
        return;
    }

    await transport.sendMail({
        from: env.EMAIL_FROM,
        to,
        subject,
        text: `${intro}\n\n${action}: ${url}\n\nIf you didn't request this, you can ignore this email.`,
        html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(action)}</a></p><p>If you didn't request this, you can ignore this email.</p>`,
    });
};

// Auth requests don't wait for delivery: waiting would reveal, by response time, which emails exist.
export const sendInBackground = (email: LinkEmail) => {
    sendLinkEmail(email).catch((e) => console.error(`Failed to send "${email.subject}":`, e));
};
