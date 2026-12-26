import nodemailer from 'nodemailer';
import { env } from '../config/env';

type Message = { to: string; subject: string; text: string; html: string };
type LinkEmail = { to: string; subject: string; intro: string; action: string; url: string };

const sendWithResend = async (message: Message) => {
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            'User-Agent': 'learnwise-backend',
        },
        body: JSON.stringify({ from: env.EMAIL_FROM, ...message }),
        signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(`Resend refused the email (${res.status}): ${body?.message ?? res.statusText}`);
    }
};

const smtp = env.SMTP_URL && !env.RESEND_API_KEY ? nodemailer.createTransport(env.SMTP_URL) : null;

export const emailProvider = env.RESEND_API_KEY ? 'Resend' : smtp ? 'SMTP' : null;

const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const FOOTER = "If you didn't request this, you can ignore this email.";

// Email clients ignore most CSS, so styles are inline and the layout is a table.
const renderHtml = ({ subject, intro, action, url }: LinkEmail) => `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px">
<tr><td style="padding:32px">
<p style="margin:0 0 24px;font-size:18px;font-weight:bold">LearnWise</p>
<h1 style="margin:0 0 12px;font-size:22px">${escapeHtml(subject)}</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.5">${escapeHtml(intro)}</p>
<p style="margin:0 0 24px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 24px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold">${escapeHtml(action)}</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#475569;word-break:break-all">Or open this link:<br>${escapeHtml(url)}</p>
<p style="margin:0;font-size:13px;color:#475569">${FOOTER}</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;

export const sendLinkEmail = async (email: LinkEmail) => {
    const { to, subject, intro, action, url } = email;

    if (!emailProvider) {
        // Development only: env.ts requires a provider in production.
        console.log(`\n[email] To: ${to}\n[email] ${subject}\n[email] ${url}\n`);
        return;
    }

    const message = {
        to,
        subject,
        text: `${intro}\n\n${action}: ${url}\n\n${FOOTER}`,
        html: renderHtml(email),
    };

    if (smtp) await smtp.sendMail({ from: env.EMAIL_FROM, ...message });
    else await sendWithResend(message);
};

// Auth requests don't wait for delivery: waiting would reveal, by response time, which emails exist.
export const sendInBackground = (email: LinkEmail) => {
    sendLinkEmail(email).catch((e) => console.error(`Failed to send "${email.subject}":`, e));
};
