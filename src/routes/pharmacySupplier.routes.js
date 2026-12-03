import { Router } from "express";
import {
  getPharmacySuppliers,
  getPharmacySupplierById,
  createPharmacySupplier,
  updatePharmacySupplier,
  deletePharmacySupplier,
  getPharmacySupplierHistory,
  recordPharmacySupplierPayment,
  createPharmacySupplierPurchase,
} from "../controllers/pharmacySupplier.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router({ mergeParams: true });

// Allow authenticated pharmacy staff or admins
router.use(verifyPharmacyAccess);

router.route("/")
  .get(getPharmacySuppliers)
  .post(requirePermission("suppliers", "stock_in"), createPharmacySupplier);

router.route("/:id/history")
  .get(getPharmacySupplierHistory);

router.route("/:id/payments")
  .post(requirePermission("suppliers"), recordPharmacySupplierPayment);

router.route("/:id/purchases")
  .post(requirePermission("suppliers", "stock_in", "inventory"), createPharmacySupplierPurchase);

router.route("/:id")
  .get(getPharmacySupplierById)
  .put(requirePermission("suppliers"), updatePharmacySupplier)
  .delete(requirePermission("suppliers"), deletePharmacySupplier);

export default router;
