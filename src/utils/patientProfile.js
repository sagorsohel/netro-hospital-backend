import { and, eq, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { patients } from "../db/schema.js";
import { generateId } from "./generateId.js";
import { ApiError } from "./ApiError.js";

const digitsOf = (phone) => String(phone || "").replace(/[^0-9]/g, "").slice(-11);
const clean = (v) => (v === undefined || v === null ? "" : String(v).trim());
const toAge = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Next free customer ID like PAT-2026-0007 (based on the highest number used this year).
 */
export async function generateUniquePatientId(tx = db) {
  const year = new Date().getFullYear();
  const prefix = `PAT-${year}-`;
  const res = await tx.execute(sql`
    SELECT COALESCE(MAX(CAST(SUBSTRING(patient_id FROM ${prefix.length + 1}::int) AS INTEGER)), 0) AS n
    FROM patients WHERE patient_id ~ ${"^" + prefix + "[0-9]+$"}
  `);
  const rows = res.rows || res;
  const next = Number(rows?.[0]?.n || 0) + 1;
  return `${prefix}${String(next).padStart(4, "0")}`;
}

/**
 * Every place that takes a customer (serial, admission, lab test) uses this, so the
 * customer always ends up in the Customer/Patient profile list:
 *  - patientId given  -> that profile (error if it does not exist)
 *  - same phone + same name already saved -> that profile (blank details filled in)
 *  - otherwise -> a new profile is created
 * Returns { patient, created }.
 */
export async function findOrCreatePatient(input = {}, { status = "Active", tx = db } = {}) {
  const ref = clean(input.patientId);
  if (ref) {
    const [found] = await tx
      .select()
      .from(patients)
      .where(or(eq(patients.id, ref), eq(patients.patientId, ref)))
      .limit(1);
    if (!found) throw ApiError.notFound(`Patient "${ref}" not found`);
    return { patient: found, created: false };
  }

  const name = clean(input.patientName || input.name) || "Unknown Patient";
  const phone = clean(input.patientPhone || input.phone);
  const digits = digitsOf(phone);
  const age = toAge(input.patientAge ?? input.age);
  const gender = clean(input.patientGender || input.gender) || null;
  const address = clean(input.patientAddress || input.address) || null;
  const email = clean(input.patientEmail || input.email) || null;
  const bloodGroup = clean(input.patientBloodGroup || input.bloodGroup) || null;

  // same customer typed again as "new": same phone number and same name
  if (digits.length >= 6) {
    const [match] = await tx
      .select()
      .from(patients)
      .where(
        and(
          sql`RIGHT(REGEXP_REPLACE(COALESCE(${patients.phone}, ''), '[^0-9]', '', 'g'), 11) = ${digits}`,
          sql`LOWER(TRIM(${patients.name})) = ${name.toLowerCase()}`
        )
      )
      .limit(1);
    if (match) {
      const fill = {};
      if (!match.age && age) fill.age = age;
      if (!match.gender && gender) fill.gender = gender;
      if (!match.address && address) fill.address = address;
      if (!match.email && email) fill.email = email;
      if (!match.bloodGroup && bloodGroup) fill.bloodGroup = bloodGroup;
      if (Object.keys(fill).length) {
        const [updated] = await tx
          .update(patients)
          .set({ ...fill, updatedAt: new Date() })
          .where(eq(patients.id, match.id))
          .returning();
        return { patient: updated || match, created: false };
      }
      return { patient: match, created: false };
    }
  }

  const now = new Date();
  const values = {
    id: generateId("pat"),
    patientId: await generateUniquePatientId(tx),
    name,
    age,
    dob: input.dob || null,
    gender: gender || "Other",
    phone,
    email,
    bloodGroup,
    address,
    guardianName: input.guardianName || null,
    guardianPhone: input.guardianPhone || null,
    guardianRelation: input.guardianRelation || null,
    emergencyContact: input.emergencyContact || null,
    maritalStatus: input.maritalStatus || "Single",
    occupation: input.occupation || null,
    allergies: input.allergies || null,
    status,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const [created] = await tx.insert(patients).values(values).returning();
    return { patient: created, created: true };
  } catch (err) {
    // two saves at the same moment picked the same ID: try once more with a fresh one
    if (!/patient_id|unique/i.test(String(err?.message || err?.cause?.message))) throw err;
    values.patientId = `PAT-${now.getFullYear()}-${Date.now().toString().slice(-6)}`;
    const [created] = await tx.insert(patients).values(values).returning();
    return { patient: created, created: true };
  }
}
