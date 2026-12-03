import { Router } from "express";
import { getProfitLoss, getOverview } from "../controllers/pharmacyReport.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Reports for the pharmacy app (login required)
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/profit-loss", requirePermission("profit_loss"), getProfitLoss);
router.get("/overview", requirePermission("dashboard"), getOverview);

export default router;
