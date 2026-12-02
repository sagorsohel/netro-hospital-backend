import { Router } from "express";
import { listExpenses, createExpense, updateExpense, deleteExpense } from "../controllers/pharmacyExpense.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

// Pharmacy expenses — scoped to the logged-in pharmacy
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);
router.get("/", listExpenses);
router.post("/", createExpense);
router.put("/:id", updateExpense);
router.delete("/:id", deleteExpense);

export default router;
