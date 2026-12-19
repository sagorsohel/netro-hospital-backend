import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { pushTokens, pharmacyUsers } from "../db/schema.js";
import { effectivePermissions } from "./permissions.js";

/**
 * Push notifications through Expo's push service (it delivers to Android via the
 * Firebase key uploaded to EAS, and to iPhone via Apple). Never throws: a failed
 * notification must not break an order.
 */
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const isExpoToken = (t) => typeof t === "string" && /^Expo(nent)?PushToken\[.+\]$/.test(t);

export const sendPush = async (tokens, { title, body, data = {}, channelId = "orders", sound = "default", categoryId }) => {
  const list = [...new Set(tokens.filter(isExpoToken))];
  if (!list.length) return { sent: 0 };
  let sent = 0;
  try {
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(chunk.map((to) => ({ to, title, body, data, sound, channelId, priority: "high", ...(categoryId ? { categoryId } : {}) }))),
      });
      const json = await res.json().catch(() => ({}));
      const tickets = Array.isArray(json?.data) ? json.data : [];
      // phones that uninstalled the app / logged out: forget their token
      const dead = chunk.filter((_, k) => tickets[k]?.details?.error === "DeviceNotRegistered");
      if (dead.length) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
      sent += tickets.filter((t) => t?.status === "ok").length;
    }
  } catch (e) {
    console.warn("⚠️ push notification failed:", e?.message || e);
  }
  return { sent };
};

/** Tell one app customer something (e.g. order status changed) */
export const notifyCustomer = async (appCustomerId, message) => {
  try {
    const rows = await db
      .select({ token: pushTokens.token })
      .from(pushTokens)
      .where(and(eq(pushTokens.ownerType, "customer"), eq(pushTokens.ownerId, String(appCustomerId))));
    return sendPush(rows.map((r) => r.token), message);
  } catch (e) {
    console.warn("⚠️ notifyCustomer failed:", e?.message || e);
    return { sent: 0 };
  }
};

/** Tell the staff of a pharmacy who may handle online orders (e.g. a new order arrived) */
export const notifyPharmacyStaff = async (pharmacyId, message, permission = "online_orders", { exceptUserId } = {}) => {
  try {
    const rows = await db
      .select({ token: pushTokens.token, ownerId: pushTokens.ownerId, role: pharmacyUsers.role, permissions: pharmacyUsers.permissions, isActive: pharmacyUsers.isActive })
      .from(pushTokens)
      .innerJoin(pharmacyUsers, eq(pharmacyUsers.id, pushTokens.ownerId))
      .where(and(eq(pushTokens.ownerType, "pharmacy_user"), eq(pharmacyUsers.pharmacyId, Number(pharmacyId))));
    const tokens = rows
      .filter((r) => r.isActive && r.ownerId !== exceptUserId && effectivePermissions(r.role, r.permissions).includes(permission))
      .map((r) => r.token);
    return sendPush(tokens, message);
  } catch (e) {
    console.warn("⚠️ notifyPharmacyStaff failed:", e?.message || e);
    return { sent: 0 };
  }
};

/**
 * A new app order: loud "new order" sound on its own Android channel, and a Confirm button on the notification.
 * The phone sets up the channel "new-orders" and the category "new_order" (netro-app/src/lib/push.js);
 * the sound file is bundled in the app (assets/sounds/new_order.wav).
 */
export const NEW_ORDER_PUSH = { channelId: "new-orders", sound: "new_order.wav", categoryId: "new_order" };
