import { Router } from "express";
import { getProfitLoss, getOverview } from "../controllers/pharmacyReport.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

// Reports for the pharmacy app (login required)
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/profit-loss", getProfitLoss);
router.get("/overview", getOverview);

export default router;
