/**
 * Clean the whole database and start fresh with ONE super admin login.
 *
 *   1) See what is there (deletes nothing):
 *        npm run db:reset -- --email you@example.com --password YourPass
 *   2) Really delete everything:
 *        npm run db:reset -- --email you@example.com --password YourPass --yes
 *      (it asks you to type DELETE before it starts)
 *
 * What it does with --yes:
 *   - saves a backup of every table to netro-backend/backups/db-backup-<date>.json
 *   - empties EVERY table (hospital, pharmacy, shareholders, customers, orders, logins…)
 *     and restarts the ID counters (pharmacy IDs start from 1001 again)
 *   - creates one super admin with the email + password you gave
 * The tables themselves stay, so the app keeps working.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import { db, client } from "../db/index.js";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
};
const has = (name) => args.includes(`--${name}`);

const email = String(arg("email") || "").trim().toLowerCase();
const password = String(arg("password") || "");
const name = String(arg("name") || "Super Admin").trim();
const phone = String(arg("phone") || "").replace(/[^\d+]/g, "") || null;
const yes = has("yes");

const rowsOf = (r) => (Array.isArray(r) ? r : r?.rows || []);
const quote = (t) => `"${String(t).replace(/"/g, '""')}"`;

const done = async (code = 0) => {
  try {
    await client?.end?.({ timeout: 5 });
  } catch {
    // ignore
  }
  process.exit(code);
};

const ask = (q) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => {
      rl.close();
      resolve(a);
    });
  });

async function main() {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error("❌ Give the super admin email:  --email you@example.com");
    return done(1);
  }
  if (password.length < 6) {
    console.error("❌ Give a password of at least 6 characters:  --password YourPass");
    return done(1);
  }

  const dbUrl = process.env.DATABASE_URL || "";
  const host = (dbUrl.match(/@([^/:?]+)/) || [])[1] || "(test database)";
  console.log(`\n🗄️  Database: ${host}`);

  // every table in the app (not the migration bookkeeping tables)
  const tables = rowsOf(
    await db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY tablename`)
  ).map((r) => r.tablename);
  if (!tables.length) {
    console.log("No tables found. Nothing to clean.");
    return done(0);
  }

  let total = 0;
  const counts = [];
  for (const t of tables) {
    const [c] = rowsOf(await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${quote(t)}`)));
    const n = Number(c?.n || 0);
    total += n;
    counts.push([t, n]);
  }
  console.log(`\n${tables.length} tables, ${total} rows in total:`);
  for (const [t, n] of counts) if (n) console.log(`   ${t.padEnd(34)} ${n}`);
  console.log(`\nAfter cleaning, the only login will be:  ${email}  (super admin)`);

  if (!yes) {
    console.log("\nℹ️  Nothing was deleted. To really delete everything, run the same command with  --yes  at the end.\n");
    return done(0);
  }

  if (process.stdin.isTTY) {
    const answer = await ask(`\n⚠️  This deletes ALL ${total} rows and cannot be undone (a backup file is saved first).\n   Type DELETE to continue: `);
    if (answer.trim() !== "DELETE") {
      console.log("Stopped. Nothing was deleted.");
      return done(0);
    }
  }

  // 1) backup
  const backupDir = path.resolve(process.cwd(), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(backupDir, `db-backup-${stamp}.json`);
  const backup = { createdAt: new Date().toISOString(), database: host, tables: {} };
  for (const t of tables) backup.tables[t] = rowsOf(await db.execute(sql.raw(`SELECT * FROM ${quote(t)}`)));
  fs.writeFileSync(backupFile, JSON.stringify(backup));
  console.log(`\n💾 Backup saved: ${backupFile}`);

  // 2) empty every table + 3) the new super admin — all or nothing
  const hash = await bcrypt.hash(password, 10);
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`TRUNCATE TABLE ${tables.map(quote).join(", ")} RESTART IDENTITY CASCADE`));
    await tx.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB`);
    await tx.execute(sql`
      INSERT INTO users (id, name, email, password, role, phone, branch_name, is_active, permissions, created_at, updated_at)
      VALUES (${`usr-${Date.now()}`}, ${name}, ${email}, ${hash}, 'super_admin', ${phone}, 'Main Hospital', true, NULL, now(), now())
    `);
  });

  console.log(`🧹 All ${tables.length} tables are empty now.`);
  console.log(`👑 Super admin created: ${email}`);
  console.log("\n✅ Done. Restart the backend, then log in to the hospital system with this email and password.\n");
  return done(0);
}

main().catch(async (err) => {
  console.error("\n❌ Failed — nothing was changed in the database (everything is undone on error).");
  console.error(err?.message || err);
  await done(1);
});
