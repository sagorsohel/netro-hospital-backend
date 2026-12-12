import { Router } from "express";
import {
  getPharmacyCustomers,
  getPharmacyCustomerById,
  createPharmacyCustomer,
  updatePharmacyCustomer,
  deletePharmacyCustomer,
  getCustomerHistory,
  settleCustomerDue,
  getMembership,
  giveMembership,
  removeMembership,
  resetMemberPassword,
} from "../controllers/pharmacyCustomer.controller.js";
import {
  getCustomerReminders,
  createCustomerReminder,
  updateCustomerReminder,
  deleteCustomerReminder,
} from "../controllers/medicineReminder.controller.js";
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

// app membership (login to the Netro Pharmacy app)
router.get("/:id/membership", getMembership);
router.post("/:id/membership", requirePermission("customers"), giveMembership);
router.delete("/:id/membership", requirePermission("customers"), removeMembership);
router.post("/:id/membership/reset-password", requirePermission("customers"), resetMemberPassword);

// medicine reminders (main branch only) -> alarms in the customer's app
router.get("/:id/reminders", getCustomerReminders);
router.post("/:id/reminders", requirePermission("customers"), createCustomerReminder);
router.put("/:id/reminders/:reminderId", requirePermission("customers"), updateCustomerReminder);
router.delete("/:id/reminders/:reminderId", requirePermission("customers"), deleteCustomerReminder);

router.route("/:id")
  .get(getPharmacyCustomerById)
  .put(requirePermission("customers"), updatePharmacyCustomer)
  .delete(requirePermission("customers"), deletePharmacyCustomer);

export default router;

