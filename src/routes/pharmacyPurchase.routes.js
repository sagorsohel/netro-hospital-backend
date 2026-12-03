import { Router } from "express";
import { getPurchaseVouchers } from "../controllers/pharmacyPurchase.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Purchase history (stock-in vouchers) — scoped to the logged-in pharmacy
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/", requirePermission("purchases", "stock_in", "suppliers"), getPurchaseVouchers);

export default router;
