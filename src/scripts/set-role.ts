// Creates the first admin: npm run user:role -- someone@example.com admin
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { roleEnum, user } from '../db/schema';

const [email, role] = process.argv.slice(2);
const validRole = roleEnum.enumValues.find((r) => r === role);

if (!email || !validRole) {
    console.error(`Usage: npm run user:role -- <email> <${roleEnum.enumValues.join('|')}>`);
    process.exitCode = 1;
} else {
    const [updated] = await db
        .update(user)
        .set({ role: validRole })
        .where(eq(user.email, email.toLowerCase()))
        .returning({ email: user.email, role: user.role });

    if (updated) {
        console.log(`${updated.email} is now ${updated.role}.`);
    } else {
        console.error(`No user with email ${email}. Sign up in the app first.`);
        process.exitCode = 1;
    }
}

await pool.end();
