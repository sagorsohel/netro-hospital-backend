import { sql } from "drizzle-orm";
import { db } from "./index.js";

/**
 * Hospital user permissions (safe: only adds a column, never deletes data).
 * The first time, every existing "admin" becomes "super_admin" so nobody loses access —
 * from then on the super admin decides who is admin and who gets which pages.
 */
export async function ensureHospitalAccessSchema() {
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB;`);
  const res = await db.execute(sql`SELECT count(*)::int AS n FROM users WHERE role = 'super_admin';`);
  const rows = res.rows || res;
  const n = Number(rows?.[0]?.n || 0);
  if (n === 0) {
    const up = await db.execute(sql`UPDATE users SET role = 'super_admin', updated_at = now() WHERE role = 'admin' RETURNING id;`);
    const changed = (up.rows || up || []).length;
    if (changed) console.log(`🔐 ${changed} admin account(s) are now super admin (can manage pharmacies and give permissions).`);
  }
  console.log("✅ Hospital permissions ready!");
}
