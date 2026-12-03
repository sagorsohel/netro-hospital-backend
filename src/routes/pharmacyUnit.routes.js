import { Router } from "express";
import {
  getPharmacyUnits,
  seedDefaultPharmacyUnits,
  createPharmacyUnit,
  updatePharmacyUnit,
  deletePharmacyUnit,
} from "../controllers/pharmacyUnit.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router({ mergeParams: true });

router.use(verifyPharmacyAccess);

router.post("/seed-defaults", seedDefaultPharmacyUnits);

router.route("/")
  .get(getPharmacyUnits)
  .post(requirePermission("product_settings", "stock_in"), createPharmacyUnit);

router.route("/:id")
  .put(requirePermission("product_settings", "stock_in"), updatePharmacyUnit)
  .delete(requirePermission("product_settings", "stock_in"), deletePharmacyUnit);

export default router;
