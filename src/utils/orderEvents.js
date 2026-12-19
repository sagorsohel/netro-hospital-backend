import { db } from "../db/index.js";
import { onlineOrderEvents } from "../db/schema.js";
import { generateId } from "./generateId.js";

/**
 * One line of history for an online order: who did what, when, and how long after the order came in.
 * Never throws — history must not break the order itself.
 */
export const logOrderEvent = async (order, action, actor = {}, note = null) => {
  try {
    const placed = order?.createdAt ? new Date(order.createdAt).getTime() : null;
    await db.insert(onlineOrderEvents).values({
      id: generateId("oev"),
      orderId: String(order.id),
      orderNo: order.orderNo || null,
      pharmacyId: order.pharmacyId ?? null,
      action,
      actorType: actor.type || "pharmacy_user",
      actorId: actor.id ? String(actor.id) : null,
      actorName: actor.name || null,
      note: note ? String(note).slice(0, 300) : null,
      minutesSinceOrder: placed ? Math.max(0, Math.round((Date.now() - placed) / 60000)) : null,
      createdAt: new Date(),
    });
  } catch (e) {
    console.warn("⚠️ order history not saved:", e?.message || e);
  }
};

/** who is acting, from req.actor (pharmacy user or hospital admin) */
export const actorOf = (req) => ({
  type: req.actor?.type === "admin" ? "admin" : "pharmacy_user",
  id: req.actor?.id || null,
  name: req.actor?.name || (req.actor?.type === "admin" ? "Hospital admin" : "Pharmacy"),
});
