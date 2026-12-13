import { Router } from "express";
import {
  createPharmacy,
  getPharmacies,
  getPharmacyById,
  updatePharmacy,
  updatePharmacyStatus,
  setMainBranch,
  resetOwnerPassword,
} from "../controllers/pharmacy.controller.js";
import { verifyToken, requireRoles } from "../middleware/auth.js";
import { requireSuperAdmin } from "../middleware/hospitalAccess.js";
import { validate } from "../middleware/validate.js";
import {
  pharmacyIdParamSchema,
  createPharmacySchema,
  updatePharmacySchema,
  pharmacyStatusSchema,
  mainBranchSchema,
  listPharmaciesQuerySchema,
  resetPasswordSchema,
} from "../validators/pharmacy.validator.js";

// Pharmacy registry. Seeing it: users with the "Pharmacies" page.
// Creating, editing, switching off, main branch, owner password: super admin only.
// Middleware is applied per route (not router.use) because /pharmacies/:pharmacyId/users
// is served by pharmacyUser.routes.js with pharmacy-token auth.
const router = Router();
const adminOnly = [verifyToken, requireRoles("admin")];
const superOnly = [verifyToken, requireSuperAdmin];
const withId = validate({ params: pharmacyIdParamSchema });

router.get("/", ...adminOnly, validate({ query: listPharmaciesQuerySchema }), getPharmacies);
router.post("/", ...superOnly, validate({ body: createPharmacySchema }), createPharmacy);
router.get("/:pharmacyId", ...adminOnly, withId, getPharmacyById);
router.put("/:pharmacyId", ...superOnly, withId, validate({ body: updatePharmacySchema }), updatePharmacy);
router.patch("/:pharmacyId/status", ...superOnly, withId, validate({ body: pharmacyStatusSchema }), updatePharmacyStatus);
router.patch("/:pharmacyId/main-branch", ...superOnly, withId, validate({ body: mainBranchSchema }), setMainBranch);
router.post(
  "/:pharmacyId/reset-owner-password",
  ...superOnly,
  withId,
  validate({ body: resetPasswordSchema }),
  resetOwnerPassword
);

export default router;
