import { Router } from "express";
import {
  getPharmacyInvoices,
  getPharmacyInvoiceById,
  createPharmacyInvoice,
} from "../controllers/pharmacyInvoice.controller.js";
import { requirePermission } from "../utils/permissions.js";

const router = Router();

router.get("/", getPharmacyInvoices);
router.post("/", requirePermission("pos"), createPharmacyInvoice);
router.get("/:id", getPharmacyInvoiceById);

export default router;

