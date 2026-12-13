import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

// Load environment variables before any other module reads process.env
import "dotenv/config";

import app from "./app.js";
import { sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { users } from "./db/schema.js";
import { seedDatabase } from "./db/seed.js";
import { ensureShareholderSchema } from "./db/ensureShareholderSchema.js";
import { ensurePharmacySchema } from "./db/ensurePharmacySchema.js";
import { ensureHospitalAccessSchema } from "./db/ensureHospitalAccessSchema.js";
import { startReminderPushes } from "./utils/reminders.js";

const PORT = process.env.PORT || 5000;

// Start Server and verify DB connection
app.listen(PORT, async () => {
  console.log(`🏥 Netro Hospital Server running on port ${PORT}`);
  console.log(`👉 http://localhost:${PORT}`);

  // users.permissions column first (login and seeding read it)
  try {
    await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB;`);
  } catch {
    // brand-new database: the seeder creates the tables, the step below adds the column
  }

  try {
    const existingUsers = await db.select({ count: users.id }).from(users);
    console.log(`⚡ Connected to Neon PostgreSQL via Drizzle ORM!`);
    if (existingUsers.length === 0) {
      console.log("🌱 Database is empty. Running initial seeder...");
      await seedDatabase();
    }
  } catch (err) {
    console.warn("⚠️ Database ping warning:", err.message);
  }

  // Hospital page permissions + super admin (safe: never deletes data)
  try {
    await ensureHospitalAccessSchema();
  } catch (err) {
    console.warn("⚠️ Hospital permissions update failed:", err.message);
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
