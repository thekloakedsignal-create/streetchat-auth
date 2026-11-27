import { neon } from '@neondatabase/serverless';
for (const [label, url] of [
  ["neondb_owner + gateway token", "postgresql://neondb_owner:nt_live_5e09db47b7b5_HdHlQAwYyctQpzHhzFyzmo93uEySGe45@ep-polished-dust-betwdji5.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require"],
  ["authenticator + gateway token", "postgresql://authenticator:nt_live_5e09db47b7b5_HdHlQAwYyctQpzHhzFyzmo93uEySGe45@ep-polished-dust-betwdji5.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require"],
]) {
  try {
    const sql = neon(url);
    console.log(label, "=>", await sql`SELECT current_user AS u`);
  } catch(e) { console.log(label, "FAILED:", e.message.slice(0,120)); }
}
