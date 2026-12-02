import { Router } from "express";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { pharmacyUsers } from "../db/schema.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

// Everyone who can be chosen as the seller at the POS: all active staff of this pharmacy
// (owner/admin, manager, pharmacist, cashier, staff). Any logged-in pharmacy user may read it.
const router = Router();
router.use(verifyPharmacyAccess);

const ROLE_ORDER = sql`CASE ${pharmacyUsers.role} WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'pharmacist' THEN 2 WHEN 'cashier' THEN 3 ELSE 4 END`;

router.get("/", async (req, res, next) => {
  try {
    const pharmacyId = Number(req.actor?.pharmacyId || req.query.pharmacyId || 1001);
    const rows = await db
      .select({ id: pharmacyUsers.id, name: pharmacyUsers.name, role: pharmacyUsers.role, phone: pharmacyUsers.phone })
      .from(pharmacyUsers)
      .where(and(eq(pharmacyUsers.pharmacyId, pharmacyId), eq(pharmacyUsers.isActive, true)))
      .orderBy(ROLE_ORDER, asc(pharmacyUsers.name));
    res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
});

export default router;
