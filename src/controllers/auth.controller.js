import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { and, eq, ne, sql } from "drizzle-orm";
import { normalizePhone, samePhone } from "../utils/phone.js";
import {
  HOSPITAL_PERMISSIONS,
  SUPER_ADMIN,
  effectiveHospitalPermissions,
  isFullAccess,
  isSuperAdmin,
  sanitizeHospitalPermissions,
} from "../middleware/hospitalAccess.js";

/** roles a hospital user can have (shareholder logins are made from the Shareholder Panel) */
export const HOSPITAL_ROLES = ["super_admin", "admin", "custom", "receptionist", "lab_technician", "accountant", "doctor", "hr_manager", "pharmacist", "staff", "manager"];
/** accounts made with a phone number only get a hidden placeholder email (email must be unique) */
const PHONE_EMAIL_DOMAIN = "@phone.netro.local";
const phoneEmail = (phone) => `${normalizePhone(phone)}${PHONE_EMAIL_DOMAIN}`;
const realEmail = (email) => (email && !String(email).endsWith(PHONE_EMAIL_DOMAIN) ? email : null);

/** what the browser gets about a user (never the password) */
const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: realEmail(u.email),
  role: u.role,
  branchName: u.branchName,
  phone: u.phone,
  avatar: u.avatar,
  isActive: u.isActive,
  isSuperAdmin: u.role === SUPER_ADMIN,
  // pages they can open now, and the custom list (null = role defaults / full access)
  permissions: effectiveHospitalPermissions(u),
  customPermissions: Array.isArray(u.permissions) ? u.permissions : null,
  createdAt: u.createdAt,
});

const JWT_SECRET = process.env.JWT_SECRET || "netro_hospital_jwt_super_secret_key_2026_secure";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";

// 1. User Login (Admin & Pharmacist)
export const login = async (req, res, next) => {
  try {
    // Body validated by loginSchema (email is trimmed & lowercased)
    const { email, password } = req.body;

    // Find user by email, or by phone number when no "@" was typed
    const byPhone = !String(email).includes("@");
    const found = byPhone
      ? await db.select().from(users).where(samePhone(users.phone, email)).limit(2)
      : await db.select().from(users).where(eq(users.email, email)).limit(1);
    const user = found.length === 1 ? found[0] : null;

    if (!user) {
      return res.status(401).json({
        success: false,
        message: found.length > 1 ? "More than one account uses this phone number. Log in with your email." : "Invalid email/phone or password.",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account is deactivated. Please contact administration.",
      });
    }

    // Compare password
    const isPasswordMatch = await bcrypt.compare(password, user.password);
    if (!isPasswordMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid email/phone or password.",
      });
    }

    // Generate JWT Token
    const payload = {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

    // Respond with sanitized user data
    res.json({
      success: true,
      message: `Welcome back, ${user.name}!`,
      token,
      user: publicUser(user),
    });
  } catch (error) {
    next(error);
  }
};

// 2. User Registration
export const register = async (req, res, next) => {
  try {
    // Body validated by registerSchema (email is trimmed & lowercased)
    const { name, email: normalizedEmail, password, branchName, phone } = req.body;

    // Open sign-up only creates the very first account (it becomes the super admin).
    // After that the super admin creates accounts from "Users & Permissions".
    const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
    if (anyUser) {
      return res.status(403).json({
        success: false,
        message: "Sign-up is closed. Ask the super admin to create your account.",
      });
    }
    const role = SUPER_ADMIN;

    // Check if user already exists
    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail));

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: "A user with this email address already exists.",
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    const userId = `usr-${Date.now()}`;

    const newUser = {
      id: userId,
      name,
      email: normalizedEmail,
      password: hashedPassword,
      role,
      branchName: branchName || "Main Hospital",
      phone: phone || null,
      avatar: `https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100&auto=format&fit=crop&q=80`,
      isActive: true,
    };

    await db.insert(users).values(newUser);

    // Generate token for auto login
    const token = jwt.sign(
      { id: newUser.id, email: newUser.email, role: newUser.role, name: newUser.name },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.status(201).json({
      success: true,
      message: "User registered successfully.",
      token,
      user: publicUser(newUser),
    });
  } catch (error) {
    next(error);
  }
};

// 3. Get Authenticated User Profile
export const getMe = async (req, res) => {
  res.json({
    success: true,
    data: publicUser({ ...req.user, permissions: req.user.customPermissions ?? null }),
  });
};

// 4. Change Password
export const changePassword = async (req, res, next) => {
  try {
    // Body validated by changePasswordSchema
    const { currentPassword, newPassword } = req.body;

    // Get user with password from DB
    const [user] = await db.select().from(users).where(eq(users.id, req.user.id));
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: "Current password does not match.",
      });
    }

    const hashedNew = await bcrypt.hash(newPassword, 10);
    await db.update(users).set({ password: hashedNew, updatedAt: new Date() }).where(eq(users.id, req.user.id));

    res.json({
      success: true,
      message: "Password changed successfully.",
    });
  } catch (error) {
    next(error);
  }
};

// 5. Get All Users (needs "Users & Permissions")
export const getUsers = async (req, res, next) => {
  try {
    const list = await db.select().from(users).where(ne(users.role, "shareholder")).orderBy(users.createdAt);
    res.json({
      success: true,
      data: list.map(publicUser),
      pages: HOSPITAL_PERMISSIONS,
      canManageSuperAdmins: isSuperAdmin(req.user),
    });
  } catch (error) {
    next(error);
  }
};

const fail = (res, status, message) => res.status(status).json({ success: false, message });

/** role + permissions from a request, checked against who is asking */
const readAccess = (req, res, current = null) => {
  const role = req.body.role !== undefined ? String(req.body.role) : current?.role || "custom";
  if (!HOSPITAL_ROLES.includes(role)) return fail(res, 400, `Role must be one of: ${HOSPITAL_ROLES.join(", ")}.`), null;
  if (role === SUPER_ADMIN && !isSuperAdmin(req.user)) return fail(res, 403, "Only a super admin can make another super admin."), null;
  if (role === "admin" && current?.role !== "admin" && !isFullAccess(req.user)) return fail(res, 403, "Only a super admin or admin can make someone an admin."), null;
  let permissions = current ? current.permissions ?? null : null;
  if (req.body.permissions !== undefined) permissions = sanitizeHospitalPermissions(req.body.permissions);
  // full-access roles don't need a list
  if (role === SUPER_ADMIN || role === "admin") permissions = null;
  else if (role === "custom" && !permissions) permissions = [];
  // someone who is not an admin can only hand out pages they have themselves
  if (!isFullAccess(req.user) && Array.isArray(permissions) && req.body.permissions !== undefined) {
    const mine = req.user.permissions || [];
    const extra = permissions.filter((k) => !mine.includes(k));
    if (extra.length) return fail(res, 403, `You can only give pages you have yourself. Not allowed: ${extra.join(", ")}.`), null;
  }
  return { role, permissions };
};

const phoneTaken = async (phone, exceptId) => {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(exceptId ? and(samePhone(users.phone, phone), ne(users.id, exceptId)) : samePhone(users.phone, phone))
    .limit(1);
  return rows.length > 0;
};

const countSuperAdmins = async () => {
  const [r] = await db.select({ n: sql`count(*)`.mapWith(Number) }).from(users).where(and(eq(users.role, SUPER_ADMIN), eq(users.isActive, true)));
  return r?.n || 0;
};

// 6. Create a login: phone number (and/or email) + password + pages
export const createUser = async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const phone = normalizePhone(req.body.phone || "");
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2) return fail(res, 400, "Write the person's name.");
    if (!phone && !email) return fail(res, 400, "Give a phone number (or an email) to log in with.");
    if (phone && !/^\+?\d{10,15}$/.test(phone)) return fail(res, 400, "Phone number looks wrong. Write it like 01712345678.");
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, "Email looks wrong.");
    if (password.length < 6) return fail(res, 400, "Password must be at least 6 characters.");
    const access = readAccess(req, res);
    if (!access) return;
    if (phone && (await phoneTaken(phone))) return fail(res, 409, "Another account already uses this phone number.");
    const loginEmail = email || phoneEmail(phone);
    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, loginEmail));
    if (existing) return fail(res, 409, "Another account already uses this email.");

    const [created] = await db
      .insert(users)
      .values({
        id: `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        name,
        email: loginEmail,
        password: await bcrypt.hash(password, 10),
        role: access.role,
        permissions: access.permissions,
        phone: phone || null,
        branchName: String(req.body.branchName || "").trim() || "Main Hospital",
        isActive: true,
      })
      .returning();

    res.status(201).json({
      success: true,
      message: `${created.name} can now log in with ${phone || email}.`,
      data: publicUser(created),
    });
  } catch (error) {
    next(error);
  }
};

// 7. Edit a login: name, phone/email, password (optional), role, pages, active
export const updateUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [current] = await db.select().from(users).where(eq(users.id, id));
    if (!current || current.role === "shareholder") return fail(res, 404, "User not found.");
    const self = current.id === req.user.id;
    if (current.role === SUPER_ADMIN && !isSuperAdmin(req.user)) return fail(res, 403, "Only a super admin can change a super admin.");

    const set = { updatedAt: new Date() };
    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (name.length < 2) return fail(res, 400, "Write the person's name.");
      set.name = name;
    }
    if (req.body.phone !== undefined) {
      const phone = normalizePhone(req.body.phone || "");
      if (phone && !/^\+?\d{10,15}$/.test(phone)) return fail(res, 400, "Phone number looks wrong. Write it like 01712345678.");
      if (phone && (await phoneTaken(phone, id))) return fail(res, 409, "Another account already uses this phone number.");
      set.phone = phone || null;
    }
    if (req.body.email !== undefined) {
      const email = String(req.body.email || "").trim().toLowerCase();
      const phone = set.phone !== undefined ? set.phone : current.phone;
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, "Email looks wrong.");
      if (!email && !phone) return fail(res, 400, "Keep a phone number or an email to log in with.");
      const loginEmail = email || phoneEmail(phone);
      const [taken] = await db.select({ id: users.id }).from(users).where(and(eq(users.email, loginEmail), ne(users.id, id)));
      if (taken) return fail(res, 409, "Another account already uses this email.");
      set.email = loginEmail;
    } else if (set.phone !== undefined && !realEmail(current.email)) {
      // phone-only account: keep the hidden login email in step with the phone
      if (!set.phone) return fail(res, 400, "Keep a phone number or an email to log in with.");
      set.email = phoneEmail(set.phone);
    }
    if (req.body.password) {
      if (String(req.body.password).length < 6) return fail(res, 400, "Password must be at least 6 characters.");
      set.password = await bcrypt.hash(String(req.body.password), 10);
    }
    if (req.body.role !== undefined || req.body.permissions !== undefined) {
      if (self) return fail(res, 403, "You can't change your own role or pages. Ask another super admin.");
      const access = readAccess(req, res, current);
      if (!access) return;
      if (current.role === SUPER_ADMIN && access.role !== SUPER_ADMIN && (await countSuperAdmins()) <= 1) {
        return fail(res, 400, "This is the last super admin. Make someone else super admin first.");
      }
      set.role = access.role;
      set.permissions = access.permissions;
    }
    if (req.body.isActive !== undefined) {
      const active = Boolean(req.body.isActive);
      if (self && !active) return fail(res, 400, "You can't switch off your own account.");
      if (!active && current.role === SUPER_ADMIN && (await countSuperAdmins()) <= 1) return fail(res, 400, "This is the last super admin.");
      set.isActive = active;
    }

    const [updated] = await db.update(users).set(set).where(eq(users.id, id)).returning();
    res.json({ success: true, message: `${updated.name} saved.`, data: publicUser(updated) });
  } catch (error) {
    next(error);
  }
};

// 8. Delete a login (the user presses Delete and confirms)
export const deleteUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [current] = await db.select().from(users).where(eq(users.id, id));
    if (!current || current.role === "shareholder") return fail(res, 404, "User not found.");
    if (current.id === req.user.id) return fail(res, 400, "You can't delete your own account.");
    if (current.role === SUPER_ADMIN) {
      if (!isSuperAdmin(req.user)) return fail(res, 403, "Only a super admin can delete a super admin.");
      if ((await countSuperAdmins()) <= 1) return fail(res, 400, "This is the last super admin.");
    }
    await db.delete(users).where(eq(users.id, id));
    res.json({ success: true, message: `${current.name}'s login was deleted.` });
  } catch (error) {
    next(error);
  }
};


