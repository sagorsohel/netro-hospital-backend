import { Router } from "express";
import { previewPharmacyReset, resetPharmacyData } from "../controllers/pharmacyReset.controller.js";
import { verifyPharmacyAccess, requirePharmacyRoles } from "../middleware/pharmacyAuth.js";

// "Start fresh" — pharmacy owner (or hospital admin) only
const router = Router();
router.use(verifyPharmacyAccess, requirePharmacyRoles("owner"));
router.get("/preview", previewPharmacyReset);
router.post("/", resetPharmacyData);

export default router;
