import jwt from "jsonwebtoken";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { effectiveHospitalPermissions, hasModulePermission, hospitalAccessError, isFullAccess } from "./hospitalAccess.js";

// Shareholder logins are view-only: they may read hospital expenses & equipment,
// their own profile, and change their own password. Everything else is blocked here,
// so new routes are closed to shareholders by default.
const SHAREHOLDER_ALLOWED = [
  { methods: ["GET"], pattern: /^\/api(\/v1)?\/expenses(\/.*)?$/ },
  { methods: ["GET"], pattern: /^\/api(\/v1)?\/equipment(\/.*)?$/ },
  { methods: ["GET"], pattern: /^\/api(\/v1)?\/auth\/me$/ },
  { methods: ["GET"], pattern: /^\/api(\/v1)?\/shareholders\/me(\/hospital)?$/ },
  { methods: ["POST", "PUT"], pattern: /^\/api(\/v1)?\/auth\/change-password$/ },
];

const isShareholderAllowed = (req) => {
  const path = (req.originalUrl || "").split("?")[0].replace(/\/+$/, "");
  return SHAREHOLDER_ALLOWED.some((r) => r.methods.includes(req.method) && r.pattern.test(path));
};

export const verifyToken = async (req, res, next) => {

  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Access denied. No authentication token provided in Authorization header.",
      });
    }

    const token = authHeader.split(" ")[1];
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication token missing.",
      });
    }

    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || "netro_hospital_jwt_super_secret_key_2026_secure"
    );

    // Pharmacy-system tokens are not valid for hospital APIs
    if (decoded.scope === "pharmacy") {
      return res.status(401).json({
        success: false,
        message: "Pharmacy tokens cannot access hospital resources.",
      });
    }

    // Fetch fresh user from DB to verify active status
    const [user] = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        branchName: users.branchName,
        phone: users.phone,
        avatar: users.avatar,
        isActive: users.isActive,
        permissions: users.permissions,
      })
      .from(users)
      .where(eq(users.id, decoded.id));

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User associated with this token no longer exists.",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Account has been deactivated. Please contact administrator.",
      });
    }

    if (user.role === "shareholder" && !isShareholderAllowed(req)) {
      return res.status(403).json({
        success: false,
        message: "Shareholder accounts can only view hospital expenses and equipment.",
      });
    }

    // page permissions: a user may only change (and for private pages, see) what they were given
    const denied = hospitalAccessError(req, user);
    if (denied) {
      return res.status(403).json({ success: false, message: denied });
    }

    req.user = { ...user, permissions: effectiveHospitalPermissions(user), customPermissions: user.permissions ?? null };
    next();
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Token has expired. Please login again.",
      });
    }
    return res.status(401).json({
      success: false,
      message: "Invalid token or signature verification failed.",
      error: error.message,
    });
  }
};

// Role-based access control
export const requireRoles = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized request.",
      });
    }

    // super admin / admin, or a user who was given this page's permission, passes the old "admin" checks
    const adminRoute = allowedRoles.includes("admin") || allowedRoles.includes("super_admin");
    if (adminRoute && (isFullAccess(req.user) || hasModulePermission(req, req.user))) {
      return next();
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. You do not have permissions for this action. Required role: ${allowedRoles.join(
          ", "
        )}. Your role: ${req.user.role}`,
      });
    }

    next();
  };
};

export const authenticate = verifyToken;

