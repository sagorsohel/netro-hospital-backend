import { Router } from "express";
import { getProfitLoss, getOverview } from "../controllers/pharmacyReport.controller.js";
import { getStaffSales, saveHandover } from "../controllers/staffSales.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Reports for the pharmacy app (login required)
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/profit-loss", requirePermission("profit_loss"), getProfitLoss);
router.get("/overview", requirePermission("dashboard"), getOverview);
// staff daily sales + cash given to the owner (recording it: owner / hospital admin only)
router.get("/staff-sales", requirePermission("staff_sales"), getStaffSales);
router.put("/staff-sales/handover", requirePermission("staff_sales"), saveHandover);

export default router;
