import { Router } from "express";
import {
  customerStatus,
  customerSetPassword,
  customerLogin,
  customerMe,
  customerUpdateMe,
  customerChangePassword,
} from "../controllers/customerAuth.controller.js";
import { verifyCustomerToken } from "../middleware/customerAuth.js";

// Customer app login (members only — membership is given by a pharmacy)
const router = Router();

router.post("/status", customerStatus);
router.post("/set-password", customerSetPassword);
router.post("/login", customerLogin);
router.get("/me", verifyCustomerToken, customerMe);
router.put("/me", verifyCustomerToken, customerUpdateMe);
router.post("/change-password", verifyCustomerToken, customerChangePassword);

export default router;
