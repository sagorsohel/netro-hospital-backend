import { Router } from "express";
import { getPurchaseVouchers } from "../controllers/pharmacyPurchase.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

// Purchase history (stock-in vouchers) — scoped to the logged-in pharmacy
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/", getPurchaseVouchers);

export default router;
