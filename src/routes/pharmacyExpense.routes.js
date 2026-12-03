import { Router } from "express";
import { listExpenses, createExpense, updateExpense, deleteExpense } from "../controllers/pharmacyExpense.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

// Pharmacy expenses — scoped to the logged-in pharmacy
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess, requirePermission("expenses"));
router.get("/", listExpenses);
router.post("/", createExpense);
router.put("/:id", updateExpense);
router.delete("/:id", deleteExpense);

export default router;
