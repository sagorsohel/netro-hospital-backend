import { Router } from "express";
import { getHospitalDashboard } from "../controllers/dashboard.controller.js";
import { verifyToken } from "../middleware/auth.js";

// Hospital admin home page (shareholders are blocked by verifyToken's allow-list)
const router = Router();
router.get("/", verifyToken, getHospitalDashboard);

export default router;
