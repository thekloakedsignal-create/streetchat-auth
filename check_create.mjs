import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.NEON_DATABASE_URL);
console.log("db create priv:", await sql`SELECT has_database_privilege(current_database(),'CREATE') AS v`);
console.log("member of pg_database_owner:", await sql`SELECT pg_has_role('authenticator','pg_database_owner','member') AS v`);
console.log("member of neondb_owner:", await sql`SELECT pg_has_role('authenticator','neondb_owner','member') AS v`);
try { console.log("create schema:", await sql`CREATE SCHEMA rag`); } catch(e){ console.log("create schema FAILED:", e.message); }
try { console.log("create table in rag:", await sql`CREATE TABLE rag.t1 (id int)`); } catch(e){ console.log("create table rag FAILED:", e.message); }
try { console.log("create table in auth schema:", await sql`CREATE SCHEMA authenticator`); } catch(e){ console.log("create auth schema FAILED:", e.message); }
