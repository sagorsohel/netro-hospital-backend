import { db } from "./index.js";
import { sql } from "drizzle-orm";
import { assignMissingSkus } from "../utils/sku.js";

const tableExists = async (name) => {
  const rows = await db.execute(sql`SELECT to_regclass(${"public." + name}) AS t`);
  const list = rows.rows || rows;
  return !!list?.[0]?.t;
};

/**
 * Keeps the pharmacy tables up to date for the medicine SKU / barcode, dosage rules
 * and box price features. Non-destructive (only ADD COLUMN / CREATE ... IF NOT EXISTS)
 * and runs on every server start.
 */
export async function ensurePharmacySchema() {
  console.log("⚡ Checking pharmacy schema (SKU, dosage rules)...");

  if (await tableExists("medicines")) {
    await db.execute(sql`
      ALTER TABLE medicines
        ADD COLUMN IF NOT EXISTS sku VARCHAR(13),
        ADD COLUMN IF NOT EXISTS box_selling_price NUMERIC(12, 2),
        ADD COLUMN IF NOT EXISTS dosage_rule_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS dosage_rule VARCHAR(150),
        ADD COLUMN IF NOT EXISTS dosage_instruction VARCHAR(300),
        ADD COLUMN IF NOT EXISTS dosage_note VARCHAR(500),
        ADD COLUMN IF NOT EXISTS max_discount_percent NUMERIC(5, 2),
        ADD COLUMN IF NOT EXISTS image_url VARCHAR(500),
        ADD COLUMN IF NOT EXISTS documents JSONB DEFAULT '[]'::jsonb;
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS medicines_sku_unique ON medicines (sku);`);

    // Every existing medicine gets its own 13-digit SKU once
    const filled = await assignMissingSkus();
    if (filled) console.log(`   gave ${filled} existing medicine(s) a 13-digit SKU`);
  } else {
    console.warn("⚠️ medicines table not found — skipped SKU columns.");
  }

  if (await tableExists("pharmacy_users")) {
    // per-staff page permissions (null = full access, as before)
    await db.execute(sql`ALTER TABLE pharmacy_users ADD COLUMN IF NOT EXISTS permissions JSONB;`);
  }

  if (await tableExists("pharmacies")) {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pharmacy_dosage_rules (
        id VARCHAR(64) PRIMARY KEY,
        pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
        name VARCHAR(150) NOT NULL,
        instruction VARCHAR(300),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pharmacy_expenses (
        id VARCHAR(64) PRIMARY KEY,
        pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
        expense_date VARCHAR(10) NOT NULL,
        category VARCHAR(80) NOT NULL,
        title VARCHAR(200) NOT NULL,
        amount NUMERIC(12, 2) NOT NULL,
        payment_method VARCHAR(50) DEFAULT 'Cash',
        note VARCHAR(1000),
        documents JSONB DEFAULT '[]'::jsonb,
        created_by VARCHAR(150),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pharmacy_expenses_date_idx ON pharmacy_expenses (pharmacy_id, expense_date);`);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pharmacy_customer_payments (
        id VARCHAR(64) PRIMARY KEY,
        pharmacy_id INTEGER NOT NULL,
        customer_id VARCHAR(64) NOT NULL,
        receipt_no VARCHAR(40) NOT NULL,
        payment_date VARCHAR(10) NOT NULL,
        amount NUMERIC(12, 2) NOT NULL,
        payment_method VARCHAR(50) DEFAULT 'Cash',
        note VARCHAR(500),
        allocations JSONB DEFAULT '[]'::jsonb,
        created_by_id VARCHAR(64),
        created_by_name VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pharmacy_customer_payments_cust_idx ON pharmacy_customer_payments (customer_id);`);
  }

  // who sold / who bought
  if (await tableExists("pharmacy_invoices")) {
    await db.execute(sql`
      ALTER TABLE pharmacy_invoices
        ADD COLUMN IF NOT EXISTS seller_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS seller_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS seller_role VARCHAR(50),
        ADD COLUMN IF NOT EXISTS created_by_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS created_by_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS pharmacy_id INTEGER,
        ADD COLUMN IF NOT EXISTS customer_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2),
        ADD COLUMN IF NOT EXISTS due_amount NUMERIC(12, 2),
        ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50),
        ADD COLUMN IF NOT EXISTS discount_note VARCHAR(300),
        ADD COLUMN IF NOT EXISTS cash_received NUMERIC(12, 2),
        ADD COLUMN IF NOT EXISTS change_amount NUMERIC(12, 2);
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pharmacy_invoices_customer_idx ON pharmacy_invoices (customer_id);`);
    // older fully-paid sales: paid = total, due = 0 (only fills empty values)
    await db.execute(sql`
      UPDATE pharmacy_invoices SET paid_amount = grand_total, due_amount = 0
      WHERE paid_amount IS NULL AND (status IS NULL OR status = 'Paid');
    `);
    // link older sales to their customer by customer code or phone (only empty links)
    if (await tableExists("pharmacy_customers")) {
      await db.execute(sql`
        UPDATE pharmacy_invoices i
        SET customer_id = c.id, pharmacy_id = COALESCE(i.pharmacy_id, c.pharmacy_id)
        FROM pharmacy_customers c
        WHERE i.customer_id IS NULL
          AND (
            (i.member_id IS NOT NULL AND i.member_id = c.customer_code)
            OR (i.phone = c.phone AND i.phone <> '01700000000')
          );
      `);
    }
  }
  if (await tableExists("pharmacy_supplier_purchases")) {
    await db.execute(sql`
      ALTER TABLE pharmacy_supplier_purchases
        ADD COLUMN IF NOT EXISTS created_by_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS created_by_name VARCHAR(255);
    `);
  }

  // Repair: medicines saved with a buying price of 0 (only the total bill was typed) made
  // profit look too high. Fill the price from what was really paid to suppliers. Only 0 / empty prices change.
  if ((await tableExists("medicines")) && (await tableExists("pharmacy_supplier_purchases"))) {
    const fixed = await db.execute(sql`
      UPDATE medicines m
      SET purchase_price_per_box = ROUND(
        (s.amount / s.pieces)
          * GREATEST(COALESCE(NULLIF(m.quantity_per_strip, 0), NULLIF(m.piece_per_packet, 0), 1), 1)
          * GREATEST(COALESCE(NULLIF(m.quantity_per_box, 0), NULLIF(m.packet_per_carton, 0), 1), 1),
        2)
      FROM (
        SELECT medicine_id, SUM(total_amount) AS amount, SUM(total_pieces) AS pieces
        FROM pharmacy_supplier_purchases
        WHERE medicine_id IS NOT NULL
        GROUP BY medicine_id
      ) s
      WHERE s.medicine_id = m.id
        AND s.pieces > 0 AND s.amount > 0
        AND (m.purchase_price_per_box IS NULL OR m.purchase_price_per_box = 0)
      RETURNING m.id;
    `);
    const n = (fixed.rows || fixed).length || 0;
    if (n) console.log(`   filled the missing buying price of ${n} medicine(s) from supplier purchases`);
  }

  // Main branch: only one pharmacy can be the main branch (enforced by a partial unique index)
  if (await tableExists("pharmacies")) {
    await db.execute(sql`ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS is_main_branch BOOLEAN NOT NULL DEFAULT false;`);
    await db.execute(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS pharmacies_one_main_branch
        ON pharmacies (is_main_branch) WHERE is_main_branch = true;
    `);
  }

  console.log("✅ Pharmacy schema ready!");
}
