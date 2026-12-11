import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { pushTokens, pharmacyUsers, appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { JWT_SECRET, PHARMACY_TOKEN_SCOPE } from "../middleware/pharmacyAuth.js";
import { CUSTOMER_TOKEN_SCOPE } from "../middleware/customerAuth.js";

/** who owns this login token: customer / pharmacy_user / hospital_user */
const ownerFromRequest = async (req) => {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) throw ApiError.unauthorized("Please log in.");
  let d;
  try {
    d = jwt.verify(header.slice(7), JWT_SECRET);
  } catch {
    throw ApiError.unauthorized("Please log in again.");
  }
  if (d.scope === CUSTOMER_TOKEN_SCOPE) {
    const [c] = await db.select({ id: appCustomers.id }).from(appCustomers).where(eq(appCustomers.id, String(d.id)));
    if (!c) throw ApiError.unauthorized("Please log in again.");
    return { ownerType: "customer", ownerId: c.id, pharmacyId: null };
  }
  if (d.scope === PHARMACY_TOKEN_SCOPE) {
    const [u] = await db.select({ id: pharmacyUsers.id, pharmacyId: pharmacyUsers.pharmacyId }).from(pharmacyUsers).where(eq(pharmacyUsers.id, String(d.id)));
    if (!u) throw ApiError.unauthorized("Please log in again.");
    return { ownerType: "pharmacy_user", ownerId: u.id, pharmacyId: u.pharmacyId };
  }
  return { ownerType: "hospital_user", ownerId: String(d.id), pharmacyId: null };
};

const validToken = (t) => typeof t === "string" && t.length <= 255 && /^Expo(nent)?PushToken\[.+\]$/.test(t);

/**
 * @desc Save this phone's push token for the logged-in person (called after login / app start)
 * @route POST /api/v1/push-tokens  { token, platform? }
 */
export const registerPushToken = async (req, res, next) => {
  try {
    const { token, platform } = req.body || {};
    if (!validToken(token)) throw ApiError.badRequest("Invalid push token.");
    const owner = await ownerFromRequest(req);
    await db
      .insert(pushTokens)
      .values({ token, ...owner, platform: platform ? String(platform).slice(0, 20) : null, updatedAt: new Date() })
      .onConflictDoUpdate({ target: pushTokens.token, set: { ...owner, platform: platform ? String(platform).slice(0, 20) : null, updatedAt: new Date() } });
    res.json({ success: true, message: "Notifications are on for this phone." });
  } catch (e) {
    next(e);
  }
};

/**
 * @desc Stop notifications to this phone (on logout)
 * @route DELETE /api/v1/push-tokens  { token }
 */
export const removePushToken = async (req, res, next) => {
  try {
    const { token } = req.body || {};
    if (validToken(token)) await db.delete(pushTokens).where(eq(pushTokens.token, token));
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
};
