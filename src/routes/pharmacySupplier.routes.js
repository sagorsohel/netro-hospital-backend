import { Router } from "express";
import {
  getPharmacySuppliers,
  getPharmacySupplierById,
  createPharmacySupplier,
  updatePharmacySupplier,
  deletePharmacySupplier,
} from "../controllers/pharmacySupplier.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

const router = Router({ mergeParams: true });

// Allow authenticated pharmacy staff or admins
router.use(verifyPharmacyAccess);

router.route("/")
  .get(getPharmacySuppliers)
  .post(createPharmacySupplier);

router.route("/:id")
  .get(getPharmacySupplierById)
  .put(updatePharmacySupplier)
  .delete(deletePharmacySupplier);

export default router;
