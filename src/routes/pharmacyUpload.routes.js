import { Router } from "express";
import { uploadBufferToCloudinary } from "../config/cloudinary.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { singleFileFromFields } from "../middleware/upload.js";

// File upload for the pharmacy app (medicine photos & documents).
// The hospital /upload route needs a hospital-admin token, so the pharmacy has its own.
const router = Router({ mergeParams: true });
router.use(verifyPharmacyAccess);

const FOLDERS = {
  image: "netro-pharmacy/medicines/images",
  document: "netro-pharmacy/medicines/documents",
  expense: "netro-pharmacy/expenses",
};

router.post("/", singleFileFromFields("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded. Use the "file" field.' });
    const kind = Object.hasOwn(FOLDERS, req.body?.kind) ? req.body.kind : "document";
    if (kind === "image" && !req.file.mimetype.startsWith("image/")) {
      return res.status(400).json({ success: false, message: "Product photo must be an image (JPG, PNG, WEBP…)." });
    }
    const pharmacyId = req.actor?.pharmacyId || "shared";
    try {
      const url = await uploadBufferToCloudinary(req.file.buffer, `${FOLDERS[kind]}/${pharmacyId}`, req.file.originalname);
      return res.status(201).json({
        success: true,
        data: { url, name: req.file.originalname, size: req.file.size, mimetype: req.file.mimetype },
      });
    } catch (uploadError) {
      if (String(uploadError?.message || "").includes("Cloudinary is not configured")) {
        return res.status(400).json({ success: false, message: "File upload is not set up yet (Cloudinary keys missing in netro-backend/.env)." });
      }
      throw uploadError;
    }
  } catch (err) {
    next(err);
  }
});

export default router;
