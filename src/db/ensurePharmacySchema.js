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

  // ---- Customer app: membership, online orders, push notifications (all new tables/columns)
  if (await tableExists("pharmacies")) {
    await db.execute(sql`
      ALTER TABLE pharmacies
        ADD COLUMN IF NOT EXISTS online_orders_enabled BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS delivery_enabled BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS pickup_enabled BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS delivery_charge NUMERIC(10, 2) NOT NULL DEFAULT 0;
    `);
  }
  if (await tableExists("pharmacy_customers")) {
    await db.execute(sql`
      ALTER TABLE pharmacy_customers
        ADD COLUMN IF NOT EXISTS app_member BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS member_since TIMESTAMP;
    `);
  }
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS app_customers (
      id VARCHAR(64) PRIMARY KEY,
      phone VARCHAR(20) NOT NULL UNIQUE,
      name VARCHAR(255) NOT NULL,
      member_code VARCHAR(64) NOT NULL,
      password VARCHAR(255),
      address VARCHAR(500),
      pharmacy_id INTEGER,
      pharmacy_customer_id VARCHAR(64),
      is_active BOOLEAN NOT NULL DEFAULT true,
      last_login_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT now(),
      updated_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS online_orders (
      id VARCHAR(64) PRIMARY KEY,
      order_no VARCHAR(40) NOT NULL UNIQUE,
      app_customer_id VARCHAR(64) NOT NULL,
      pharmacy_id INTEGER NOT NULL,
      customer_name VARCHAR(255) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      fulfillment VARCHAR(20) NOT NULL DEFAULT 'delivery',
      delivery_address VARCHAR(500),
      note VARCHAR(500),
      prescription_url VARCHAR(500),
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
      delivery_charge NUMERIC(10, 2) NOT NULL DEFAULT 0,
      total NUMERIC(12, 2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(40) NOT NULL DEFAULT 'Cash on delivery',
      invoice_id VARCHAR(64),
      invoice_no VARCHAR(100),
      cancel_reason VARCHAR(300),
      timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP DEFAULT now(),
      updated_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS online_orders_customer_idx ON online_orders (app_customer_id, created_at);`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS online_orders_pharmacy_idx ON online_orders (pharmacy_id, status, created_at);`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS push_tokens (
      token VARCHAR(255) PRIMARY KEY,
      owner_type VARCHAR(20) NOT NULL,
      owner_id VARCHAR(64) NOT NULL,
      pharmacy_id INTEGER,
      platform VARCHAR(20),
      updated_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS push_tokens_owner_idx ON push_tokens (owner_type, owner_id);`);

  // ---- app sales in the accounts: where a sale came from, its delivery charge, and the order it belongs to
  await db.execute(sql`
    ALTER TABLE pharmacy_invoices
      ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'pos',
      ADD COLUMN IF NOT EXISTS delivery_charge NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS online_order_id VARCHAR(64);
  `);
  // ---- an app order's medicines are kept aside (taken out of stock) once it is confirmed
  await db.execute(sql`ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS stock_held BOOLEAN NOT NULL DEFAULT false;`);

  // ---- distance-based delivery charge + who confirmed each order
  await db.execute(sql`
    ALTER TABLE pharmacies
      ADD COLUMN IF NOT EXISTS latitude NUMERIC(10, 7),
      ADD COLUMN IF NOT EXISTS longitude NUMERIC(10, 7),
      ADD COLUMN IF NOT EXISTS delivery_pricing_mode VARCHAR(10) NOT NULL DEFAULT 'flat',
      ADD COLUMN IF NOT EXISTS delivery_base_charge NUMERIC(10, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS delivery_base_km NUMERIC(6, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS delivery_per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS delivery_min_charge NUMERIC(10, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS delivery_max_km NUMERIC(6, 2),
      ADD COLUMN IF NOT EXISTS delivery_road_factor NUMERIC(4, 2) NOT NULL DEFAULT 1.30;
  `);
  await db.execute(sql`
    ALTER TABLE app_customers
      ADD COLUMN IF NOT EXISTS latitude NUMERIC(10, 7),
      ADD COLUMN IF NOT EXISTS longitude NUMERIC(10, 7);
  `);
  await db.execute(sql`
    ALTER TABLE online_orders
      ADD COLUMN IF NOT EXISTS delivery_lat NUMERIC(10, 7),
      ADD COLUMN IF NOT EXISTS delivery_lng NUMERIC(10, 7),
      ADD COLUMN IF NOT EXISTS distance_km NUMERIC(8, 2),
      ADD COLUMN IF NOT EXISTS delivery_rate_snapshot JSONB,
      ADD COLUMN IF NOT EXISTS confirmed_by_id VARCHAR(64),
      ADD COLUMN IF NOT EXISTS confirmed_by_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS confirmed_by_type VARCHAR(20),
      ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP;
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS online_order_events (
      id VARCHAR(64) PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL,
      order_no VARCHAR(40),
      pharmacy_id INTEGER,
      action VARCHAR(30) NOT NULL,
      actor_type VARCHAR(20) NOT NULL,
      actor_id VARCHAR(64),
      actor_name VARCHAR(255),
      note VARCHAR(300),
      minutes_since_order INTEGER,
      created_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS online_order_events_order_idx ON online_order_events (order_id, created_at);`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS online_order_events_actor_idx ON online_order_events (pharmacy_id, action, actor_id, created_at);`);

  // ---- medicine reminders (set by the main branch, alarms in the customer app)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS medicine_reminders (
      id VARCHAR(64) PRIMARY KEY,
      app_customer_id VARCHAR(64) NOT NULL,
      pharmacy_id INTEGER NOT NULL,
      medicine_id VARCHAR(64),
      medicine_name VARCHAR(255) NOT NULL,
      generic VARCHAR(255),
      dose VARCHAR(100),
      times JSONB NOT NULL DEFAULT '[]'::jsonb,
      meal VARCHAR(20),
      note VARCHAR(300),
      start_date VARCHAR(10) NOT NULL,
      end_date VARCHAR(10),
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_by_id VARCHAR(64),
      created_by_name VARCHAR(255),
      created_at TIMESTAMP DEFAULT now(),
      updated_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS medicine_reminders_customer_idx ON medicine_reminders (app_customer_id);`);
  await db.execute(sql`
    ALTER TABLE app_customers
      ADD COLUMN IF NOT EXISTS reminders_version INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS reminders_synced_version INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS reminders_synced_until VARCHAR(10);
  `);

  // ---- staff cash handover: did a staff member give the day's sale money to the owner?
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS staff_cash_handovers (
      id VARCHAR(64) PRIMARY KEY,
      pharmacy_id INTEGER NOT NULL,
      seller_id VARCHAR(64) NOT NULL,
      seller_name VARCHAR(255),
      sale_date VARCHAR(10) NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      expected_amount NUMERIC(12,2),
      note VARCHAR(300),
      received_by_id VARCHAR(64),
      received_by_name VARCHAR(255),
      received_at TIMESTAMP DEFAULT now(),
      updated_at TIMESTAMP DEFAULT now()
    );
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS staff_cash_handovers_day_idx ON staff_cash_handovers (pharmacy_id, seller_id, sale_date);`);

  console.log("✅ Pharmacy schema ready!");
}
