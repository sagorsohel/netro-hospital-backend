import { Router } from "express";
import {
  getOnlineOrders,
  getOnlineOrderSummary,
  getOnlineOrder,
  updateOnlineOrderStatus,
  getOnlineOrderSettings,
  updateOnlineOrderSettings,
  getDeliverySettings,
  updateDeliverySettings,
  getConfirmHistory,
} from "../controllers/onlineOrder.controller.js";
import { verifyPharmacyAccess, requirePharmacyRoles } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Online orders from the customer app — handled by the main branch staff
const router = Router();
router.use(verifyPharmacyAccess);

router.get("/summary", requirePermission("online_orders"), getOnlineOrderSummary);
router.get("/settings", requirePermission("online_orders"), getOnlineOrderSettings);
router.put("/settings", requirePharmacyRoles("owner", "manager"), updateOnlineOrderSettings);
// delivery charge per km + pharmacy location: hospital admin only (hospital admin panel → Pharmacies)
const hospitalAdminOnly = (req, res, next) =>
  req.actor?.type === "admin" ? next() : res.status(403).json({ success: false, message: "Only the hospital admin can change the delivery charge." });
router.get("/delivery-settings", hospitalAdminOnly, getDeliverySettings);
router.put("/delivery-settings", hospitalAdminOnly, updateDeliverySettings);
// who confirmed which order (owner/manager in the pharmacy panel, or the hospital admin)
router.get("/confirm-history", requirePermission("online_orders"), getConfirmHistory);
router.get("/", requirePermission("online_orders"), getOnlineOrders);
router.get("/:id", requirePermission("online_orders"), getOnlineOrder);
router.patch("/:id/status", requirePermission("online_orders"), updateOnlineOrderStatus);

export default router;
