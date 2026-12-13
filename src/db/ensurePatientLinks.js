import { sql } from "drizzle-orm";
import { db } from "./index.js";
import { findOrCreatePatient } from "../utils/patientProfile.js";

/**
 * Serial customers in the patient profile list (safe: only adds, never deletes).
 * - adds the serial's address + serial-contact columns
 * - any serial whose customer is not in the profile list yet gets a profile
 *   (same phone + name reuses an existing profile) and is linked to it
 */
export async function ensurePatientLinks() {
  await db.execute(sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS patient_address VARCHAR(500);`);
  await db.execute(sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS serial_contact VARCHAR(50);`);

  const res = await db.execute(sql`
    SELECT a.id, a.patient_name, a.patient_phone, a.patient_age, a.patient_gender, a.patient_address
    FROM appointments a
    WHERE a.patient_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = a.patient_id OR p.patient_id = a.patient_id)
    ORDER BY a.created_at
  `);
  const rows = res.rows || res;
  let linked = 0;
  for (const r of rows) {
    const { patient } = await findOrCreatePatient({
      patientName: r.patient_name,
      patientPhone: r.patient_phone,
      patientAge: r.patient_age,
      patientGender: r.patient_gender,
      patientAddress: r.patient_address,
    });
    await db.execute(sql`UPDATE appointments SET patient_id = ${patient.id} WHERE id = ${r.id}`);
    linked++;
  }
  if (linked) console.log(`👥 ${linked} serial(s) linked to customer profiles.`);
}
