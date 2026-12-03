import { Router } from "express";
import {
  getMedicines,
  getMedicineById,
  createMedicine,
  updateMedicine,
  deleteMedicine,
  getNextSku,
  getMedicineBySku,
  restockMedicine,
} from "../controllers/medicine.controller.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router();

router.get("/", getMedicines);
router.post("/", requirePermission("stock_in"), createMedicine);
router.get("/sku/next", getNextSku); // before /:id
router.get("/sku/:sku", getMedicineBySku);
router.get("/:id", getMedicineById);
router.put("/:id", requirePermission("inventory", "stock_in"), updateMedicine);
router.post("/:id/restock", requirePermission("inventory", "stock_in"), restockMedicine);
router.delete("/:id", requirePermission("inventory"), deleteMedicine);

export default router;

