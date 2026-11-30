import { Router } from "express";
import {
  getPackagingPresets,
  createPackagingPreset,
  updatePackagingPreset,
  deletePackagingPreset,
} from "../controllers/packagingPreset.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

const router = Router({ mergeParams: true });

// Allow authenticated pharmacy staff or admins
router.use(verifyPharmacyAccess);

router.route("/")
  .get(getPackagingPresets)
  .post(createPackagingPreset);

router.route("/:id")
  .put(updatePackagingPreset)
  .delete(deletePackagingPreset);

export default router;
