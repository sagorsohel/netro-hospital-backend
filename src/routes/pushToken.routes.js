import { Router } from "express";
import { registerPushToken, removePushToken } from "../controllers/pushToken.controller.js";

// Phones register their Expo push token after login (any kind of login)
const router = Router();
router.post("/", registerPushToken);
router.delete("/", removePushToken);

export default router;
