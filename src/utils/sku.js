import { db } from "../db/index.js";
import { medicines } from "../db/schema.js";
import { eq, isNull, sql } from "drizzle-orm";
import { ApiError } from "./ApiError.js";

/**
 * Medicine SKUs are EAN-13 codes, so any retail barcode scanner reads them.
 * Auto codes use GS1 prefix "2" (reserved for in-store use, never clashes with
 * a manufacturer's real barcode): 2 + 11-digit running number + check digit.
 */

/** EAN-13 check digit for the first 12 digits */
export const ean13CheckDigit = (twelve) => {
  const digits = String(twelve).split("").map(Number);
  const sum = digits.reduce((s, d, i) => s + d * (i % 2 === 0 ? 1 : 3), 0);
  return String((10 - (sum % 10)) % 10);
};

export const isValidEan13 = (code) =>
  /^[0-9]{13}$/.test(String(code || "")) && ean13CheckDigit(String(code).slice(0, 12)) === String(code)[12];

const AUTO_BASE = 200000000000n; // first 12 digits of the first auto SKU (before +1)

/** Next free auto SKU (not reserved — call again if an insert hits the unique index) */
export const nextAutoSku = async (tx = db) => {
  const [row] = await tx
    .select({ max: sql`MAX(SUBSTRING(${medicines.sku} FROM 1 FOR 12))` })
    .from(medicines)
    .where(sql`${medicines.sku} ~ '^2[0-9]{12}$'`);
  const current = row?.max ? BigInt(row.max) : AUTO_BASE;
  const body = String(current + 1n).padStart(12, "0");
  return body + ean13CheckDigit(body);
};

/**
 * Decide the SKU for a new/edited medicine.
 *  - blank -> auto code
 *  - 13 digits -> must be a valid EAN-13 and not used by another medicine
 */
export const resolveSku = async (requested, { exceptId } = {}) => {
  const raw = String(requested ?? "").replace(/\s+/g, "");
  if (!raw) return nextAutoSku();
  if (!isValidEan13(raw)) {
    throw ApiError.badRequest(`SKU "${raw}" is not a valid 13-digit barcode (EAN-13 check digit failed).`);
  }
  const [taken] = await db.select({ id: medicines.id, name: medicines.name }).from(medicines).where(eq(medicines.sku, raw));
  if (taken && taken.id !== exceptId) {
    throw ApiError.conflict(`SKU ${raw} is already used by ${taken.name}.`);
  }
  return raw;
};

/** Give every medicine without a SKU an auto code (used once at start-up) */
export const assignMissingSkus = async () => {
  const missing = await db.select({ id: medicines.id }).from(medicines).where(isNull(medicines.sku)).orderBy(medicines.createdAt);
  if (!missing.length) return 0;
  let next = BigInt((await nextAutoSku()).slice(0, 12));
  for (const m of missing) {
    const body = String(next).padStart(12, "0");
    await db.update(medicines).set({ sku: body + ean13CheckDigit(body) }).where(eq(medicines.id, m.id));
    next += 1n;
  }
  return missing.length;
};
