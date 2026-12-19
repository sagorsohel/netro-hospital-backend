import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { normalizePhone, samePhone } from "../utils/phone.js";
import { signCustomerToken } from "../middleware/customerAuth.js";
import { generateId } from "../utils/generateId.js";

/**
 * Customer app login. Two ways to get an account:
 *  1. A pharmacy gives membership -> the customer sets a password once in the app
 *     (proving it is them with the Member ID from their card / cash memo) -> logs in.
 *  2. The customer creates an account in the app (name, phone, password) -> logs in.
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
  // last delivery location picked on the map (the map opens here next time)
  location: c.latitude !== null && c.latitude !== undefined && c.longitude !== null ? { lat: Number(c.latitude), lng: Number(c.longitude) } : null,
  pharmacyId: c.pharmacyId,
  role: "customer",
});

/** Bangladesh mobile number: 01[3-9] + 8 digits */
const isBdMobile = (p) => /^01[3-9]\d{8}$/.test(p);

/** Member ID for an account made in the app, e.g. NP-482913 (unique) */
const newAppMemberCode = async () => {
  for (let i = 0; i < 8; i += 1) {
    const code = `NP-${Math.floor(100000 + Math.random() * 900000)}`;
    const [taken] = await db.select({ id: appCustomers.id }).from(appCustomers).where(eq(appCustomers.memberCode, code)).limit(1);
    if (!taken) return code;
  }
  return `NP-${Date.now().toString().slice(-8)}`;
};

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
      throw ApiError.notFound("This number has no membership from the pharmacy. Create a new account instead, or ask the pharmacy for membership.");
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
 * @desc New account from the app (no pharmacy visit needed)
 * @route POST /api/v1/customer-auth/register  { name, phone, password, address? }
 */
export const customerRegister = async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim().slice(0, 255);
    const phone = normalizePhone(req.body?.phone);
    const password = req.body?.password;
    const address = String(req.body?.address || "").trim().slice(0, 500) || null;
    if (name.length < 2) throw ApiError.badRequest("Write your name.");
    if (!isBdMobile(phone)) throw ApiError.badRequest("Write a correct mobile number, like 017XXXXXXXX.");
    if (!passwordOk(password)) throw ApiError.badRequest("Password must be at least 6 characters.");

    const existing = await findByPhone(phone);
    if (existing) {
      if (!existing.isActive) {
        throw ApiError.forbidden("This number's account is switched off. Please contact the pharmacy.");
      }
      if (!existing.password) {
        // the pharmacy already made this number a member: they set the password with the Member ID
        return res.status(409).json({
          success: false,
          code: "MEMBER_SET_PASSWORD",
          message: "This number already has membership from the pharmacy. Set your password with your Member ID.",
        });
      }
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_EXISTS",
        message: "An account with this number already exists. Please log in. Forgot the password? Ask the pharmacy to reset it.",
      });
    }

    const now = new Date();
    let created;
    try {
      [created] = await db
        .insert(appCustomers)
        .values({
          id: generateId("acu"),
          phone,
          name,
          memberCode: await newAppMemberCode(),
          password: await bcrypt.hash(password, 10),
          address,
          isActive: true,
          lastLoginAt: now,
        })
        .returning();
    } catch (e) {
      // two sign-ups with the same number at the same moment
      if (String(e?.code) === "23505") throw ApiError.conflict("An account with this number already exists. Please log in.");
      throw e;
    }
    res.status(201).json({ success: true, message: "Account created. Welcome!", token: signCustomerToken(created), user: publicCustomer(created) });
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
