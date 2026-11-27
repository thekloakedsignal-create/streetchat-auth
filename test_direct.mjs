import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.NEON_DATABASE_URL);
console.log(await sql`SELECT 1 AS ok`);
