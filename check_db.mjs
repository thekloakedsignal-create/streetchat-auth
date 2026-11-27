import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.NEON_DATABASE_URL);
console.log("tables:", await sql`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`);
console.log("extensions:", await sql`SELECT extname FROM pg_extension`);
console.log("grants:", await sql`SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' LIMIT 20`);
console.log("current:", await sql`SELECT current_user, session_user, current_database()`);
