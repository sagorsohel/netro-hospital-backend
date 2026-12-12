import { Router } from "express";
import {
  customerStatus,
  customerSetPassword,
  customerRegister,
  customerLogin,
  customerMe,
  customerUpdateMe,
  customerChangePassword,
} from "../controllers/customerAuth.controller.js";
import { verifyCustomerToken } from "../middleware/customerAuth.js";

// Customer app login: membership from a pharmacy, or an account made in the app
const router = Router();

router.post("/status", customerStatus);
router.post("/set-password", customerSetPassword);
router.post("/register", customerRegister);
router.post("/login", customerLogin);
router.get("/me", verifyCustomerToken, customerMe);
router.put("/me", verifyCustomerToken, customerUpdateMe);
router.post("/change-password", verifyCustomerToken, customerChangePassword);

export default router;
