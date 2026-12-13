import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { pharmacyUsers } from "../db/schema.js";
import { ApiError } from "./ApiError.js";
import { JWT_SECRET, PHARMACY_TOKEN_SCOPE } from "../middleware/pharmacyAuth.js";

/**
 * Pages a pharmacy staff member can be allowed to use (one per sidebar item).
 * "Profile & Settings" is always allowed. Staff management stays owner/manager only.
 */
export const PHARMACY_PERMISSIONS = [
  "dashboard",
  "pos",
  "inventory",
  "stock_in",
  "purchases",
  "invoices",
  "customers",
  "profit_loss",
  "expenses",
  "suppliers",
  "product_settings",
  "online_orders",
  "staff_sales",
];

/** Clean a permissions value from a request: array of known keys, or null (= full access) */
export const sanitizePermissions = (value) => {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw ApiError.badRequest("Permissions must be a list.");
  return [...new Set(value.map(String).filter((k) => PHARMACY_PERMISSIONS.includes(k)))];
};

/**
 * What this user may open. Owner and manager always get everything.
 * Others: their saved list, or everything when nothing was saved yet (older accounts).
 */
export const effectivePermissions = (role, saved) => {
  if (role === "owner" || role === "manager") return [...PHARMACY_PERMISSIONS];
  if (Array.isArray(saved)) return saved.filter((k) => PHARMACY_PERMISSIONS.includes(k));
  return [...PHARMACY_PERMISSIONS];
};

// Pharmacy user behind the request (from req.actor, or the Bearer token on routes without login middleware)
const loadRequester = async (req) => {
  if (req.actor) {
    if (req.actor.type === "admin") return { admin: true };
    if (req.actor.permissions !== undefined) return req.actor;
    const [u] = await db
      .select({ role: pharmacyUsers.role, permissions: pharmacyUsers.permissions })
      .from(pharmacyUsers)
      .where(eq(pharmacyUsers.id, String(req.actor.id)));
    return u ? { ...req.actor, ...u } : req.actor;
  }
  const header = req.headers?.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), JWT_SECRET);
  } catch {
    return null;
  }
  if (decoded?.scope !== PHARMACY_TOKEN_SCOPE) return { admin: true };
  const [u] = await db
    .select({ id: pharmacyUsers.id, role: pharmacyUsers.role, permissions: pharmacyUsers.permissions })
    .from(pharmacyUsers)
    .where(eq(pharmacyUsers.id, String(decoded.id)));
  return u || null;
};

/**
 * Allow the request when the pharmacy user has ANY of the given permissions.
 * Hospital admins, owners and managers always pass. Requests without a pharmacy login
 * are left to the route's own rules (some routes are public in this app).
 */
export const requirePermission =
  (...keys) =>
  async (req, res, next) => {
    try {
      const who = await loadRequester(req);
      if (!who || who.admin) return next();
      const allowed = effectivePermissions(who.role, who.permissions);
      if (keys.some((k) => allowed.includes(k))) return next();
      next(ApiError.forbidden("You don't have permission for this. Ask the pharmacy owner to allow it in Branch Staff."));
    } catch (e) {
      next(e);
    }
  };
