import { Router } from "express";
import {
  getShopInfo,
  getShopMedicines,
  getShopCategories,
  createOrder,
  getMyOrders,
  getMyOrder,
  cancelMyOrder,
  getDeliveryQuote,
  geoSearch,
  geoReverse,
} from "../controllers/shop.controller.js";
import { verifyCustomerToken } from "../middleware/customerAuth.js";
import { getMyReminders, markRemindersSynced } from "../controllers/medicineReminder.controller.js";
import { singleFileFromFields } from "../middleware/upload.js";
import { uploadBufferToCloudinary } from "../config/cloudinary.js";

// Customer app shop (logged-in members): medicines from the main branch, orders, tracking
const router = Router();
router.use(verifyCustomerToken);

router.get("/info", getShopInfo);
router.get("/medicines", getShopMedicines);
router.get("/categories", getShopCategories);
// delivery location on the map + distance-based charge
router.post("/delivery-quote", getDeliveryQuote);
router.get("/geo/search", geoSearch);
router.get("/geo/reverse", geoReverse);
router.get("/orders", getMyOrders);
router.post("/orders", createOrder);
router.get("/orders/:id", getMyOrder);
router.post("/orders/:id/cancel", cancelMyOrder);

// medicine reminders set by the main branch (the phone turns them into alarms)
router.get("/reminders", getMyReminders);
router.post("/reminders/synced", markRemindersSynced);

// prescription photo for an order
router.post("/prescription", singleFileFromFields("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded. Use the "file" field.' });
    if (!req.file.mimetype.startsWith("image/") && req.file.mimetype !== "application/pdf") {
      return res.status(400).json({ success: false, message: "Prescription must be a photo or a PDF." });
    }
    try {
      const url = await uploadBufferToCloudinary(req.file.buffer, `netro-pharmacy/prescriptions/${req.customer.id}`, req.file.originalname);
      return res.status(201).json({ success: true, data: { url, name: req.file.originalname } });
    } catch (uploadError) {
      if (String(uploadError?.message || "").includes("Cloudinary is not configured")) {
        return res.status(400).json({ success: false, message: "Photo upload is not set up on the server yet." });
      }
      throw uploadError;
    }
  } catch (err) {
    next(err);
  }
});

export default router;
