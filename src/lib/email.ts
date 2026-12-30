import { env } from '../config/env';

type Message = { to: string; subject: string; text: string; html: string };
type LinkEmail = {
    to: string;
    subject: string;
    intro: string;
    /** Shown as a list under the intro. */
    items?: string[];
    action: string;
    url: string;
    footer?: string;
};

/** Resend refused the email, so it certainly wasn't sent. */
export class EmailError extends Error {
    constructor(public status: number, message: string, public code?: string) {
        super(message);
    }

    /** Whether only this email is the problem, so emails to other people can still work. */
    get isAboutThisEmail() {
        const isAboutSender = this.code === 'invalid_from_address' || /`from`|\bfrom (address|field)/i.test(this.message);
        return (this.status === 400 || this.status === 422) && !isAboutSender;
    }
}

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
        const body = (await res.json().catch(() => null)) as { message?: string; name?: string } | null;
        throw new EmailError(res.status, `Resend refused the email (${res.status}): ${body?.message ?? res.statusText}`, body?.name);
    }
};

const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const DEFAULT_FOOTER = "If you didn't request this, you can ignore this email.";

// Email clients ignore most CSS, so styles are inline and the layout is a table.
const renderHtml = ({ subject, intro, items = [], action, url, footer = DEFAULT_FOOTER }: LinkEmail) => `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px">
<tr><td style="padding:32px">
<p style="margin:0 0 24px;font-size:18px;font-weight:bold">LearnWise</p>
<h1 style="margin:0 0 12px;font-size:22px">${escapeHtml(subject)}</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.5">${escapeHtml(intro)}</p>
${items.length ? `<ul style="margin:0 0 24px;padding-left:20px;font-size:15px;line-height:1.6">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
<p style="margin:0 0 24px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 24px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold">${escapeHtml(action)}</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#475569;word-break:break-all">Or open this link:<br>${escapeHtml(url)}</p>
<p style="margin:0;font-size:13px;color:#475569">${escapeHtml(footer)}</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;

export const sendLinkEmail = async (email: LinkEmail) => {
    const { to, subject, intro, items = [], action, url, footer = DEFAULT_FOOTER } = email;
    const list = items.map((item) => `\n- ${item}`).join('');

    if (!env.RESEND_API_KEY) {
        // Development only: env.ts requires the key in production.
        console.log(`\n[email] To: ${to}\n[email] ${subject}${list}\n[email] ${url}\n`);
        return;
    }

    await sendWithResend({
        to,
        subject,
        text: `${intro}\n${list}\n\n${action}: ${url}\n\n${footer}`,
        html: renderHtml(email),
    });
};

// Auth requests don't wait for delivery: waiting would reveal, by response time, which emails exist.
export const sendInBackground = (email: LinkEmail) => {
    sendLinkEmail(email).catch((e) => console.error(`Failed to send "${email.subject}":`, e));
};
