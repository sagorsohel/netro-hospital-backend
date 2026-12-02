import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { pharmacyUsers, users } from "../db/schema.js";
import { JWT_SECRET, PHARMACY_TOKEN_SCOPE } from "../middleware/pharmacyAuth.js";

/**
 * Who is making this request, for routes that don't require a login.
 * Uses req.actor when the auth middleware already ran, otherwise reads the Bearer token.
 * Returns { id, name, role, pharmacyId? } or null — never throws.
 */
export const getOptionalActor = async (req) => {
  if (req.actor?.id) {
    return { id: String(req.actor.id), name: req.actor.name || null, role: req.actor.role || null, pharmacyId: req.actor.pharmacyId || null };
  }
  try {
    const header = req.headers?.authorization || "";
    if (!header.startsWith("Bearer ")) return null;
    const decoded = jwt.verify(header.slice(7), JWT_SECRET);
    if (!decoded?.id) return null;
    if (decoded.scope === PHARMACY_TOKEN_SCOPE) {
      const [u] = await db
        .select({ id: pharmacyUsers.id, name: pharmacyUsers.name, role: pharmacyUsers.role, pharmacyId: pharmacyUsers.pharmacyId })
        .from(pharmacyUsers)
        .where(eq(pharmacyUsers.id, String(decoded.id)));
      return u || null;
    }
    const [a] = await db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, String(decoded.id)));
    return a ? { ...a, role: a.role === "admin" ? "admin" : a.role, pharmacyId: null } : null;
  } catch {
    return null;
  }
};

/** { createdById, createdByName } of the current user, for "who did this" columns */
export const actorStamp = async (req) => {
  const a = await getOptionalActor(req);
  return { createdById: a?.id ? String(a.id) : null, createdByName: a?.name || null };
};
