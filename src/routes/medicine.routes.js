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

const router = Router();

router.get("/", getMedicines);
router.post("/", createMedicine);
router.get("/sku/next", getNextSku); // before /:id
router.get("/sku/:sku", getMedicineBySku);
router.get("/:id", getMedicineById);
router.put("/:id", updateMedicine);
router.post("/:id/restock", restockMedicine);
router.delete("/:id", deleteMedicine);

export default router;

