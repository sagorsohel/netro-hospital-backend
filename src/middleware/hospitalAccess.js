/**
 * Hospital (management system) permissions — one key per sidebar page.
 *
 *  - super_admin: everything, and the only one who can create / edit / switch off pharmacies
 *  - admin:       every page below (no pharmacy create / edit)
 *  - any other user: exactly the pages in their permission list
 *    (older accounts with no list keep the pages their role always had)
 *  - shareholder: separate, view-only portal (handled in auth.js)
 *
 * Keep in sync with netro-management-system/src/lib/permissions.ts
 */
export const HOSPITAL_PERMISSIONS = [
  "dashboard",
  "patients",
  "serials",
  "admission_pos",
  "admission_invoices",
  "test_pos",
  "lab_workstation",
  "test_invoices",
  "pharmacies",
  "shareholders",
  "departments",
  "doctors",
  "expenses",
  "staff",
  "equipment",
  "settings",
  "users",
];

export const SUPER_ADMIN = "super_admin";
export const FULL_ACCESS_ROLES = ["super_admin", "admin"];
export const isSuperAdmin = (user) => user?.role === SUPER_ADMIN;
export const isFullAccess = (user) => FULL_ACCESS_ROLES.includes(user?.role);

/** pages each older role had before permissions existed (same as the old sidebar) */
const ROLE_DEFAULTS = {
  receptionist: ["dashboard", "patients", "serials", "admission_pos", "admission_invoices", "test_pos", "test_invoices", "doctors"],
  lab_technician: ["dashboard", "test_pos", "lab_workstation", "test_invoices"],
  accountant: ["dashboard", "admission_pos", "admission_invoices", "test_invoices", "shareholders", "expenses"],
  doctor: ["dashboard", "patients", "serials", "doctors"],
  hr_manager: ["dashboard", "departments", "staff", "equipment"],
};

/** clean a permissions value from a request: list of known keys, or null (= role defaults) */
export const sanitizeHospitalPermissions = (value) => {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  return [...new Set(value.map(String).filter((k) => HOSPITAL_PERMISSIONS.includes(k)))];
};

/** pages this user can open */
export const effectiveHospitalPermissions = (user) => {
  if (!user) return [];
  if (isFullAccess(user)) return [...HOSPITAL_PERMISSIONS];
  if (user.role === "shareholder") return [];
  const saved = Array.isArray(user.permissions) ? sanitizeHospitalPermissions(user.permissions) : null;
  if (saved) return saved;
  return ROLE_DEFAULTS[user.role] || ["dashboard"];
};

/**
 * Which page permission is needed to CHANGE things under each API path.
 * Reading (GET) stays open to every logged-in hospital user — pages share lists
 * (doctors, departments, rooms, tests) — except the private money / people pages.
 */
export const MODULE_PERMISSIONS = [
  { prefix: "/auth/users", keys: ["users"], private: true },
  { prefix: "/departments", keys: ["departments"] },
  { prefix: "/doctors", keys: ["doctors"] },
  { prefix: "/expenses", keys: ["expenses"], private: true },
  { prefix: "/staff", keys: ["staff"], private: true },
  { prefix: "/equipment", keys: ["equipment"], private: true },
  { prefix: "/rooms", keys: ["settings", "admission_pos"] },
  { prefix: "/operations", keys: ["settings"] },
  { prefix: "/tests", keys: ["settings"] },
  { prefix: "/patients", keys: ["patients", "admission_pos", "test_pos", "serials", "admission_invoices"] },
  { prefix: "/admissions", keys: ["admission_pos", "admission_invoices"] },
  { prefix: "/diagnostic-invoices", keys: ["test_pos", "test_invoices", "lab_workstation"] },
  { prefix: "/appointments", keys: ["serials"] },
  { prefix: "/serials", keys: ["serials"] },
  { prefix: "/shareholders", keys: ["shareholders"], private: true },
  { prefix: "/share-plans", keys: ["shareholders"], private: true },
  { prefix: "/dashboard", keys: ["dashboard"], private: true },
  // pharmacy list / details; creating & editing pharmacies is super admin only (pharmacy.routes.js)
  { prefix: "/pharmacies", keys: ["pharmacies"], private: true },
];

/** route guard: super admin only */
export const requireSuperAdmin = (req, res, next) => {
  if (isSuperAdmin(req.user)) return next();
  return res.status(403).json({ success: false, message: "Only the super admin can create, edit or switch off pharmacies." });
};

const apiPath = (req) => (req.originalUrl || "").split("?")[0].replace(/^\/api(\/v1)?/, "").replace(/\/+$/, "") || "/";

/** the module rule for this request, if any */
export const moduleRuleFor = (req) => {
  const p = apiPath(req);
  return MODULE_PERMISSIONS.find((m) => p === m.prefix || p.startsWith(`${m.prefix}/`)) || null;
};

/**
 * May this (already loaded) user make this request?
 * Returns null when allowed, or a message when not.
 */
export const hospitalAccessError = (req, user) => {
  if (!user || user.role === "shareholder" || isFullAccess(user)) return null;
  const rule = moduleRuleFor(req);
  if (!rule) return null;
  const reading = req.method === "GET" || req.method === "HEAD";
  if (reading && !rule.private) return null;
  const mine = effectiveHospitalPermissions(user);
  if (rule.keys.some((k) => mine.includes(k))) return null;
  return "You don't have permission for this. Ask the super admin to give you access.";
};

/** does the user have this module's permission (used by requireRoles for older admin-only routes) */
export const hasModulePermission = (req, user) => {
  if (isFullAccess(user)) return true;
  const rule = moduleRuleFor(req);
  if (!rule) return false;
  const mine = effectiveHospitalPermissions(user);
  return rule.keys.some((k) => mine.includes(k));
};
