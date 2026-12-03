import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * "Start fresh": delete a pharmacy's business data but KEEP Product Settings
 * (units, categories, generics, racks, dosage rules, packing systems), the staff
 * logins and the pharmacy itself. Owner (or hospital admin) only, with a typed "DELETE".
 */

const CONFIRM_WORD = "DELETE";

const pharmacyIdOf = (req) => {
  const id = Number(req.actor?.pharmacyId || req.query.pharmacyId || req.body?.pharmacyId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest("Pharmacy ID is required.");
  return id;
};

const rowsOf = (r) => r?.rows || r || [];
const n = (v) => Number(v) || 0;

/**
 * Medicines have no pharmacy column (they are shared). When this is the only pharmacy,
 * every medicine belongs to it. Otherwise only medicines this pharmacy bought
 * (from its own suppliers / purchases) are removed.
 */
const medicineScope = (pharmacyId, onlyPharmacy) =>
  onlyPharmacy
    ? sql`TRUE`
    : sql`(m.id IN (SELECT medicine_id FROM pharmacy_supplier_purchases WHERE pharmacy_id = ${pharmacyId} AND medicine_id IS NOT NULL)
          OR m.supplier_id IN (SELECT id FROM pharmacy_suppliers WHERE pharmacy_id = ${pharmacyId}))`;

// Old sales saved before invoices had a pharmacy column count as this pharmacy's only when it is the only one
const invoiceScope = (pharmacyId, onlyPharmacy) =>
  onlyPharmacy ? sql`(pharmacy_id = ${pharmacyId} OR pharmacy_id IS NULL)` : sql`pharmacy_id = ${pharmacyId}`;

const countAll = async (pharmacyId) => {
  const [{ total: pharmacyCount }] = rowsOf(await db.execute(sql`SELECT count(*)::int AS total FROM pharmacies`));
  const onlyPharmacy = n(pharmacyCount) <= 1;
  const one = async (q) => n(rowsOf(await db.execute(q))[0]?.c);
  const counts = {
    medicines: await one(sql`SELECT count(*)::int AS c FROM medicines m WHERE ${medicineScope(pharmacyId, onlyPharmacy)}`),
    invoices: await one(sql`SELECT count(*)::int AS c FROM pharmacy_invoices WHERE ${invoiceScope(pharmacyId, onlyPharmacy)}`),
    customers: await one(sql`SELECT count(*)::int AS c FROM pharmacy_customers WHERE pharmacy_id = ${pharmacyId}`),
    customerPayments: await one(sql`SELECT count(*)::int AS c FROM pharmacy_customer_payments WHERE pharmacy_id = ${pharmacyId}`),
    suppliers: await one(sql`SELECT count(*)::int AS c FROM pharmacy_suppliers WHERE pharmacy_id = ${pharmacyId}`),
    purchases: await one(sql`SELECT count(*)::int AS c FROM pharmacy_supplier_purchases WHERE pharmacy_id = ${pharmacyId}`),
    supplierPayments: await one(sql`SELECT count(*)::int AS c FROM pharmacy_supplier_payments WHERE pharmacy_id = ${pharmacyId}`),
    expenses: await one(sql`SELECT count(*)::int AS c FROM pharmacy_expenses WHERE pharmacy_id = ${pharmacyId}`),
  };
  const kept = {
    units: await one(sql`SELECT count(*)::int AS c FROM pharmacy_units WHERE pharmacy_id = ${pharmacyId}`),
    categories: await one(sql`SELECT count(*)::int AS c FROM pharmacy_categories WHERE pharmacy_id = ${pharmacyId}`),
    generics: await one(sql`SELECT count(*)::int AS c FROM pharmacy_generics WHERE pharmacy_id = ${pharmacyId}`),
    racks: await one(sql`SELECT count(*)::int AS c FROM pharmacy_racks WHERE pharmacy_id = ${pharmacyId}`),
    dosageRules: await one(sql`SELECT count(*)::int AS c FROM pharmacy_dosage_rules WHERE pharmacy_id = ${pharmacyId}`),
    packingSystems: await one(sql`SELECT count(*)::int AS c FROM pharmacy_packaging_presets WHERE pharmacy_id = ${pharmacyId}`),
    staff: await one(sql`SELECT count(*)::int AS c FROM pharmacy_users WHERE pharmacy_id = ${pharmacyId}`),
  };
  return { onlyPharmacy, counts, kept };
};

/**
 * @desc What a reset would delete and keep (nothing is changed)
 * @route GET /api/v1/pharmacy-data-reset/preview
 * @access Pharmacy owner, Hospital admin
 */
export const previewPharmacyReset = async (req, res, next) => {
  try {
    const pharmacyId = pharmacyIdOf(req);
    const data = await countAll(pharmacyId);
    res.json({ success: true, data: { pharmacyId, confirmWord: CONFIRM_WORD, ...data } });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete the pharmacy's business data, keeping Product Settings and staff
 * @route POST /api/v1/pharmacy-data-reset   body: { confirm: "DELETE" }
 * @access Pharmacy owner, Hospital admin
 */
export const resetPharmacyData = async (req, res, next) => {
  try {
    const pharmacyId = pharmacyIdOf(req);
    if (String(req.body?.confirm || "").trim() !== CONFIRM_WORD) {
      throw ApiError.badRequest(`Type ${CONFIRM_WORD} to confirm. Nothing was deleted.`);
    }

    const before = await countAll(pharmacyId);
    const { onlyPharmacy } = before;

    // all or nothing: if any step fails, nothing is deleted
    await db.transaction(async (tx) => {
      // medicines first (their ids are found through this pharmacy's purchases/suppliers)
      await tx.execute(sql`DELETE FROM medicines m WHERE ${medicineScope(pharmacyId, onlyPharmacy)}`);
      await tx.execute(sql`DELETE FROM pharmacy_invoices WHERE ${invoiceScope(pharmacyId, onlyPharmacy)}`);
      await tx.execute(sql`DELETE FROM pharmacy_customer_payments WHERE pharmacy_id = ${pharmacyId}`);
      await tx.execute(sql`DELETE FROM pharmacy_customers WHERE pharmacy_id = ${pharmacyId}`);
      await tx.execute(sql`DELETE FROM pharmacy_supplier_payments WHERE pharmacy_id = ${pharmacyId}`);
      await tx.execute(sql`DELETE FROM pharmacy_supplier_purchases WHERE pharmacy_id = ${pharmacyId}`);
      await tx.execute(sql`DELETE FROM pharmacy_suppliers WHERE pharmacy_id = ${pharmacyId}`);
      await tx.execute(sql`DELETE FROM pharmacy_expenses WHERE pharmacy_id = ${pharmacyId}`);
    });

    const after = await countAll(pharmacyId);
    console.log(`🧹 Pharmacy #${pharmacyId} data reset by ${req.actor?.name || req.actor?.id}:`, JSON.stringify(before.counts));
    res.json({
      success: true,
      message: "All sales, medicines, customers, suppliers, purchases and expenses were deleted. Product Settings and staff were kept.",
      data: { deleted: before.counts, kept: after.kept },
    });
  } catch (error) {
    next(error);
  }
};
