import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.NEON_DATABASE_URL);
console.log("roles:", await sql`SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles ORDER BY rolname`);
console.log("schemas:", await sql`SELECT schema_name, schema_owner FROM information_schema.schemata`);
console.log("privs:", await sql`SELECT has_schema_privilege('public','CREATE') AS can_create, has_schema_privilege('public','USAGE') AS can_use`);
console.log("my grants:", await sql`SELECT * FROM information_schema.role_table_grants WHERE grantee='authenticator'`);
console.log("db owner:", await sql`SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=current_database()`);
