import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { normalizePhone, samePhone } from "../utils/phone.js";
import { signCustomerToken } from "../middleware/customerAuth.js";

/**
 * Customer app login (members only).
 * A pharmacy gives membership -> the customer sets a password once in the app
 * (proving it is them with the Member ID from their card / cash memo) -> logs in.
 */

const findByPhone = async (phone) => {
  const clean = normalizePhone(phone);
  if (!clean || clean.replace(/\D/g, "").length < 10) return null;
  const [c] = await db.select().from(appCustomers).where(samePhone(appCustomers.phone, clean)).limit(1);
  return c || null;
};

const publicCustomer = (c) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  memberCode: c.memberCode,
  address: c.address,
  pharmacyId: c.pharmacyId,
  role: "customer",
});

const passwordOk = (p) => typeof p === "string" && p.length >= 6 && p.length <= 100;

/**
 * @desc Is this phone a member, and has the password been set? (guides the app screens)
 * @route POST /api/v1/customer-auth/status  { phone }
 */
export const customerStatus = async (req, res, next) => {
  try {
    const c = await findByPhone(req.body?.phone);
    res.json({
      success: true,
      data: { member: Boolean(c && c.isActive), passwordSet: Boolean(c?.password) },
    });
  } catch (e) {
    next(e);
  }
};

/**
 * @desc First time: set the password (needs the Member ID given by the pharmacy)
 * @route POST /api/v1/customer-auth/set-password  { phone, memberCode, password }
 */
export const customerSetPassword = async (req, res, next) => {
  try {
    const { phone, memberCode, password } = req.body || {};
    if (!passwordOk(password)) throw ApiError.badRequest("Password must be at least 6 characters.");
    const c = await findByPhone(phone);
    if (!c || !c.isActive) {
      throw ApiError.notFound("This number does not have app membership. Ask the pharmacy to give you membership first.");
    }
    if (c.password) {
      throw ApiError.conflict("Your password is already set. Please log in. Forgot it? Ask the pharmacy to reset it.");
    }
    const code = String(memberCode || "").trim().toUpperCase();
    if (!code || code !== String(c.memberCode).toUpperCase()) {
      throw ApiError.badRequest("Member ID does not match. You can find it on your membership card or cash memo.");
    }
    const hashed = await bcrypt.hash(password, 10);
    const [updated] = await db
      .update(appCustomers)
      .set({ password: hashed, lastLoginAt: new Date(), updatedAt: new Date() })
      .where(eq(appCustomers.id, c.id))
      .returning();
    res.json({ success: true, message: "Password set. Welcome!", token: signCustomerToken(updated), user: publicCustomer(updated) });
  } catch (e) {
    next(e);
  }
};

/**
 * @desc Log in with phone + password
 * @route POST /api/v1/customer-auth/login  { phone, password }
 */
export const customerLogin = async (req, res, next) => {
  try {
    const { phone, password } = req.body || {};
    const c = await findByPhone(phone);
    if (c && c.isActive && !c.password) {
      // member who has not set a password yet: the app opens the "set password" screen
      return res.status(409).json({
        success: false,
        code: "PASSWORD_NOT_SET",
        message: "Set your password first (you need your Member ID).",
      });
    }
    if (!c || !c.password || !(await bcrypt.compare(String(password || ""), c.password))) {
      throw ApiError.unauthorized("Invalid phone number or password.");
    }
    if (!c.isActive) throw ApiError.forbidden("Your membership is not active. Please contact the pharmacy.");
    const [updated] = await db
      .update(appCustomers)
      .set({ lastLoginAt: new Date() })
      .where(eq(appCustomers.id, c.id))
      .returning();
    res.json({ success: true, token: signCustomerToken(updated), user: publicCustomer(updated) });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/customer-auth/me */
export const customerMe = async (req, res) => {
  res.json({ success: true, data: publicCustomer(req.customer) });
};

/** @route PUT /api/v1/customer-auth/me  { name?, address? } */
export const customerUpdateMe = async (req, res, next) => {
  try {
    const updates = { updatedAt: new Date() };
    if (typeof req.body?.name === "string") {
      if (!req.body.name.trim()) throw ApiError.badRequest("Name cannot be empty.");
      updates.name = req.body.name.trim().slice(0, 255);
    }
    if (typeof req.body?.address === "string") updates.address = req.body.address.trim().slice(0, 500) || null;
    const [updated] = await db.update(appCustomers).set(updates).where(eq(appCustomers.id, req.customer.id)).returning();
    res.json({ success: true, message: "Profile updated.", data: publicCustomer(updated) });
  } catch (e) {
    next(e);
  }
};

/** @route POST /api/v1/customer-auth/change-password  { currentPassword, newPassword } */
export const customerChangePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!passwordOk(newPassword)) throw ApiError.badRequest("New password must be at least 6 characters.");
    const [c] = await db.select().from(appCustomers).where(eq(appCustomers.id, req.customer.id));
    if (!c?.password || !(await bcrypt.compare(String(currentPassword || ""), c.password))) {
      throw ApiError.badRequest("Current password is wrong.");
    }
    await db
      .update(appCustomers)
      .set({ password: await bcrypt.hash(newPassword, 10), updatedAt: new Date() })
      .where(eq(appCustomers.id, c.id));
    res.json({ success: true, message: "Password changed." });
  } catch (e) {
    next(e);
  }
};
