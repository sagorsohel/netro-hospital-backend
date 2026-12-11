import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db } from "../db/index.js";
import { pharmacies, pharmacyUsers } from "../db/schema.js";
import { and, eq, or } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { JWT_SECRET, JWT_EXPIRES_IN, PHARMACY_TOKEN_SCOPE } from "../middleware/pharmacyAuth.js";
import { effectivePermissions } from "../utils/permissions.js";
import { samePhone } from "../utils/phone.js";

const INVALID_CREDENTIALS = "Invalid pharmacy ID, phone number or password.";

/**
 * @desc Pharmacy user login
 * @route POST /api/v1/pharmacy-auth/login
 * @access Public
 */
export const pharmacyLogin = async (req, res, next) => {
  try {
    const { pharmacyId, phone, password } = req.body;

    // Same phone written differently ("+880 1712…", "01712…") still matches.
    // Without a pharmacy ID, the pharmacy is found from the phone + password.
    const phoneMatch = or(eq(pharmacyUsers.phone, String(phone).trim()), samePhone(pharmacyUsers.phone, phone));
    const candidates = await db
      .select({ user: pharmacyUsers, pharmacy: pharmacies })
      .from(pharmacyUsers)
      .innerJoin(pharmacies, eq(pharmacyUsers.pharmacyId, pharmacies.id))
      .where(pharmacyId ? and(eq(pharmacyUsers.pharmacyId, pharmacyId), phoneMatch) : phoneMatch)
      .limit(20);

    // Compare the password before revealing account/pharmacy status
    const matches = [];
    for (const c of candidates) {
      if (await bcrypt.compare(password, c.user.password)) matches.push(c);
    }
    if (!matches.length) throw ApiError.unauthorized(pharmacyId ? INVALID_CREDENTIALS : "Invalid phone number or password.");
    if (matches.length > 1) {
      throw ApiError.badRequest(
        `This phone number works in more than one pharmacy (${matches.map((m) => `#${m.pharmacy.id}`).join(", ")}). Please enter your Pharmacy ID too.`
      );
    }
    const row = matches[0];

    const { user, pharmacy } = row;
    if (!pharmacy.isActive) {
      throw ApiError.forbidden("This pharmacy has been deactivated. Please contact hospital administration.");
    }
    if (!user.isActive) {
      throw ApiError.forbidden("Your account has been deactivated. Please contact your pharmacy owner.");
    }

    await db.update(pharmacyUsers).set({ lastLoginAt: new Date() }).where(eq(pharmacyUsers.id, user.id));

    const token = jwt.sign(
      { id: user.id, pharmacyId: pharmacy.id, role: user.role, name: user.name, scope: PHARMACY_TOKEN_SCOPE },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.json({
      success: true,
      message: `Welcome back, ${user.name}!`,
      token,
      user: {
        id: user.id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        role: user.role,
        permissions: effectivePermissions(user.role, user.permissions),
      },
      pharmacy: {
        id: pharmacy.id,
        name: pharmacy.name,
        address: pharmacy.address,
        phone: pharmacy.phone,
        isMainBranch: Boolean(pharmacy.isMainBranch),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Current pharmacy user + their pharmacy
 * @route GET /api/v1/pharmacy-auth/me
 * @access Pharmacy user
 */
export const getPharmacyMe = async (req, res, next) => {
  try {
    const [pharmacy] = await db
      .select({
        id: pharmacies.id,
        name: pharmacies.name,
        address: pharmacies.address,
        phone: pharmacies.phone,
        email: pharmacies.email,
        licenseNo: pharmacies.licenseNo,
        isMainBranch: pharmacies.isMainBranch,
      })
      .from(pharmacies)
      .where(eq(pharmacies.id, req.actor.pharmacyId));

    const { type, pharmacyName, ...user } = req.actor;
    res.json({ success: true, data: { user: { ...user, permissions: effectivePermissions(user.role, user.permissions) }, pharmacy } });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Change own password
 * @route POST /api/v1/pharmacy-auth/change-password
 * @access Pharmacy user
 */
export const pharmacyChangePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;

    const [user] = await db
      .select({ password: pharmacyUsers.password })
      .from(pharmacyUsers)
      .where(eq(pharmacyUsers.id, req.actor.id));

    if (!(await bcrypt.compare(currentPassword, user.password))) {
      throw ApiError.unauthorized("Current password does not match.");
    }

    const hashedNew = await bcrypt.hash(newPassword, 10);
    await db
      .update(pharmacyUsers)
      .set({ password: hashedNew, updatedAt: new Date() })
      .where(eq(pharmacyUsers.id, req.actor.id));

    res.json({ success: true, message: "Password changed successfully." });
  } catch (error) {
    next(error);
  }
};
