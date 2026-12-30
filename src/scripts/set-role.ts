// Creates the first admin: npm run user:role -- someone@example.com admin
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { roleEnum, user } from '../db/schema';
import { forgetAllClasses } from '../lib/notifications';

const [email, role] = process.argv.slice(2);
const validRole = roleEnum.enumValues.find((r) => r === role);

if (!email || !validRole) {
    console.error(`Usage: npm run user:role -- <email> <${roleEnum.enumValues.join('|')}>`);
    process.exitCode = 1;
} else {
    const updated = await db.transaction(async (tx) => {
        const [before] = await tx.select().from(user).where(eq(user.email, email.toLowerCase())).for('update');
        if (!before) return undefined;
        if (before.role === 'admin' && validRole !== 'admin') await forgetAllClasses(tx, before.id);
        const [row] = await tx
            .update(user)
            .set({ role: validRole })
            .where(eq(user.id, before.id))
            .returning({ email: user.email, role: user.role });
        return row;
    });

    if (updated) {
        console.log(`${updated.email} is now ${updated.role}.`);
    } else {
        console.error(`No user with email ${email}. Sign up in the app first.`);
        process.exitCode = 1;
    }
}

await pool.end();
