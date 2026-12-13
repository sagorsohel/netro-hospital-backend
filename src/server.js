import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

// Load environment variables before any other module reads process.env
import "dotenv/config";

import app from "./app.js";
import { sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { ensureShareholderSchema } from "./db/ensureShareholderSchema.js";
import { ensurePharmacySchema } from "./db/ensurePharmacySchema.js";
import { ensureHospitalAccessSchema } from "./db/ensureHospitalAccessSchema.js";
import { ensurePatientLinks } from "./db/ensurePatientLinks.js";
import { startReminderPushes } from "./utils/reminders.js";

const PORT = process.env.PORT || 5000;

// Start Server and verify DB connection
app.listen(PORT, async () => {
  console.log(`🏥 Netro Hospital Server running on port ${PORT}`);
  console.log(`👉 http://localhost:${PORT}`);

  // users.permissions column first (login reads it)
  try {
    await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB;`);
  } catch {
    // tables not created yet (run "npm run db:push"); the step below reports it
  }

  // No sample/demo data is ever added. The first login is made with "npm run db:reset".
  try {
    await db.execute(sql`SELECT 1`);
    console.log(`⚡ Connected to Neon PostgreSQL via Drizzle ORM!`);
  } catch (err) {
    console.warn("⚠️ Database ping warning:", err.message);
  }

  // Hospital page permissions + super admin (safe: never deletes data)
  try {
    await ensureHospitalAccessSchema();
  } catch (err) {
    console.warn("⚠️ Hospital permissions update failed:", err.message);
  }

  // Serial customers -> patient profile list (safe: never deletes data)
  try {
    await ensurePatientLinks();
  } catch (err) {
    console.warn("⚠️ Patient profile linking failed:", err.message);
  }

  // Keep the shareholder tables/columns up to date (safe: never deletes data)
  try {
    await ensureShareholderSchema();
  } catch (err) {
    console.warn("⚠️ Shareholder schema update failed:", err.message);
  }

  // Medicine SKU / barcode + dosage rule columns (safe: never deletes data)
  try {
    await ensurePharmacySchema();
  } catch (err) {
    console.warn("⚠️ Pharmacy schema update failed:", err.message);
  }

  // medicine-time pushes for phones that have not set up their alarms yet
  startReminderPushes();
});
