import { Router } from "express";
import {
  getPackagingPresets,
  createPackagingPreset,
  updatePackagingPreset,
  deletePackagingPreset,
} from "../controllers/packagingPreset.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router({ mergeParams: true });

// Allow authenticated pharmacy staff or admins
router.use(verifyPharmacyAccess);

router.route("/")
  .get(getPackagingPresets)
  .post(requirePermission("product_settings", "stock_in"), createPackagingPreset);

router.route("/:id")
  .put(requirePermission("product_settings", "stock_in"), updatePackagingPreset)
  .delete(requirePermission("product_settings", "stock_in"), deletePackagingPreset);

export default router;
