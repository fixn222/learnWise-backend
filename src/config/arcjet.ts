import arcjet, { shield, detectBot, slidingWindow } from "@arcjet/node";
import { env } from "./env";

const key = env.ARCJET_KEY ?? '';

const baseRules = [
    shield({ mode: "LIVE" }),
    detectBot({
        mode: "LIVE", // Blocks requests. Use "DRY_RUN" to log only
        // Block all bots except the following
        allow: ["CATEGORY:SEARCH_ENGINE"],
    }),
];

// Requests per minute. One page can make several requests.
const LIMITS: Record<RateLimitRole, number> = {
    admin: 300,
    teacher: 200,
    student: 200,
    guest: 60,
};

// `characteristics` decides who shares a block. Arcjet remembers a bot block for a minute, and by
// default applies it to the whole IP address, so one script on a school's Wi-Fi would lock out
// everyone there. Signed-in users are therefore tracked by account, and guests by IP and browser.
const userArcjet = arcjet({ key, characteristics: ['userId'], rules: baseRules });

const userClient = (max: number) =>
    userArcjet.withRule(slidingWindow({ mode: 'LIVE', interval: '1m', max }));

export const userClients = {
    admin: userClient(LIMITS.admin),
    teacher: userClient(LIMITS.teacher),
    student: userClient(LIMITS.student),
};

export const guestClient = arcjet({
    key,
    characteristics: ['ip.src', 'http.request.headers["user-agent"]'],
    rules: baseRules,
}).withRule(
    // By IP only, so changing browsers doesn't reset the limit.
    slidingWindow({ mode: 'LIVE', interval: '1m', max: LIMITS.guest, characteristics: ['ip.src'] })
);
