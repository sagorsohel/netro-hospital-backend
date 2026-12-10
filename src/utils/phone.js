import { sql } from "drizzle-orm";

/**
 * One phone number, one patient. "+880 1712-345678", "8801712345678" and
 * "01712345678" are the same number, so they are all stored as 01712345678.
 */
export const normalizePhone = (value) => {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("880") && digits.length === 13) digits = digits.slice(2); // 8801XXXXXXXXX -> 01XXXXXXXXX
  else if (digits.length === 10 && digits.startsWith("1")) digits = `0${digits}`; // 1XXXXXXXXX -> 01XXXXXXXXX
  return digits || raw;
};

/** SQL condition: this phone column is the same number as `phone` (ignores spaces, dashes and +880) */
export const samePhone = (column, phone) => {
  const clean = normalizePhone(phone);
  const digits = clean.replace(/\D/g, "");
  if (digits.length >= 10) {
    return sql`right(regexp_replace(${column}, '[^0-9]', '', 'g'), 10) = ${digits.slice(-10)}`;
  }
  return sql`${column} = ${clean}`;
};
