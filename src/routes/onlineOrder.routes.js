import { Router } from "express";
import {
  getOnlineOrders,
  getOnlineOrderSummary,
  getOnlineOrder,
  updateOnlineOrderStatus,
  getOnlineOrderSettings,
  updateOnlineOrderSettings,
} from "../controllers/onlineOrder.controller.js";
import { verifyPharmacyAccess, requirePharmacyRoles } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Online orders from the customer app — handled by the main branch staff
const router = Router();
router.use(verifyPharmacyAccess);

router.get("/summary", requirePermission("online_orders"), getOnlineOrderSummary);
router.get("/settings", requirePermission("online_orders"), getOnlineOrderSettings);
router.put("/settings", requirePharmacyRoles("owner", "manager"), updateOnlineOrderSettings);
router.get("/", requirePermission("online_orders"), getOnlineOrders);
router.get("/:id", requirePermission("online_orders"), getOnlineOrder);
router.patch("/:id/status", requirePermission("online_orders"), updateOnlineOrderStatus);

export default router;
