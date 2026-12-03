import { Router } from "express";
import {
  getPharmacyCustomers,
  getPharmacyCustomerById,
  createPharmacyCustomer,
  updatePharmacyCustomer,
  deletePharmacyCustomer,
  getCustomerHistory,
  settleCustomerDue,
} from "../controllers/pharmacyCustomer.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router();

// Allow authenticated pharmacy staff or admins
router.use(verifyPharmacyAccess);

router.route("/")
  .get(getPharmacyCustomers)
  .post(createPharmacyCustomer);

router.get("/:id/history", getCustomerHistory);
router.post("/:id/payments", requirePermission("customers"), settleCustomerDue);

router.route("/:id")
  .get(getPharmacyCustomerById)
  .put(requirePermission("customers"), updatePharmacyCustomer)
  .delete(requirePermission("customers"), deletePharmacyCustomer);

export default router;

