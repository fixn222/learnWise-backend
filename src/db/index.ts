import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { env } from '../config/env';

// A regular connection pool, because the Neon HTTP driver can't run interactive transactions.
export const pool = new Pool({ connectionString: env.DATABASE_URL, max: 10 });

// Neon closes idle connections; without a listener that would crash the process.
pool.on('error', (e) => console.error('Idle database connection error:', e.message));

export const db = drizzle(pool);
