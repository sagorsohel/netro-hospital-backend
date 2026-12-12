import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { medicines, onlineOrders, pharmacies, pharmacyCustomers, appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { samePhone } from "../utils/phone.js";
import { notifyCustomer } from "../utils/push.js";
import { ACTIVE_STATUSES, nextStatuses, customerMessage, ORDER_STATUS } from "../utils/orderFlow.js";
import { createPharmacyInvoice } from "./pharmacyInvoice.controller.js";

/**
 * Online orders, for the pharmacy that receives them (the main branch).
 * Staff confirm -> pack -> send out / ready for pickup -> mark delivered.
 * Confirm: the medicines are taken out of stock (kept aside for this order, so the counter can't sell them).
 * Cancel after confirm: they go back to stock.
 * Delivered: a normal sale invoice is made (source "app", delivery charge included) — counted in sales & profit.
 */

// pharmacy users see their own pharmacy; hospital admins may pass ?pharmacyId (or see all)
const scopePharmacyId = (req) => (req.actor?.type === "admin" ? (Number(req.query.pharmacyId) || null) : Number(req.actor.pharmacyId));

const loadOrder = async (req) => {
  const pid = scopePharmacyId(req);
  const conds = [eq(onlineOrders.id, String(req.params.id))];
  if (pid) conds.push(eq(onlineOrders.pharmacyId, pid));
  const [o] = await db.select().from(onlineOrders).where(and(...conds));
  if (!o) throw ApiError.notFound("Order not found for this pharmacy.");
  return o;
};

/**
 * @desc Orders list with counts per status
 * @route GET /api/v1/online-orders?status=pending|active|completed|cancelled|all&search&page
 */
export const getOnlineOrders = async (req, res, next) => {
  try {
    const pid = scopePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 20);
    const base = pid ? [eq(onlineOrders.pharmacyId, pid)] : [];
    const conditions = [...base];
    const status = String(req.query.status || "active");
    if (status === "active") conditions.push(inArray(onlineOrders.status, ACTIVE_STATUSES));
    else if (status !== "all" && ORDER_STATUS[status]) conditions.push(eq(onlineOrders.status, status));
    const search = String(req.query.search || "").trim();
    if (search) {
      let digits = search.replace(/\D/g, "");
      if (digits.startsWith("880")) digits = digits.slice(2);
      conditions.push(
        or(
          ilike(onlineOrders.orderNo, `%${search}%`),
          ilike(onlineOrders.customerName, `%${search}%`),
          ...(digits.length >= 3 ? [sql`regexp_replace(${onlineOrders.phone}, '[^0-9]', '', 'g') LIKE ${`%${digits}%`}`] : [])
        )
      );
    }
    const where = combineConditions(conditions);
    const [rows, [{ total }], counts] = await Promise.all([
      db.select().from(onlineOrders).where(where).orderBy(desc(onlineOrders.createdAt)).limit(limit).offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(onlineOrders).where(where),
      db
        .select({ status: onlineOrders.status, n: sql`count(*)`.mapWith(Number) })
        .from(onlineOrders)
        .where(combineConditions(base))
        .groupBy(onlineOrders.status),
    ]);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n]));
    byStatus.active = ACTIVE_STATUSES.reduce((a, s) => a + (byStatus[s] || 0), 0);
    byStatus.all = counts.reduce((a, c) => a + c.n, 0);
    res.json({ success: true, data: rows, counts: byStatus, pagination: buildPaginationMeta(total, page, limit) });
  } catch (e) {
    next(e);
  }
};

/**
 * @route GET /api/v1/online-orders/summary
 * badge numbers for the menu + today's numbers (Dhaka day) for the Online Orders page
 */
export const getOnlineOrderSummary = async (req, res, next) => {
  try {
    const pid = scopePharmacyId(req);
    const mine = pid ? [eq(onlineOrders.pharmacyId, pid)] : [];
    // "today" in Dhaka (UTC+6); timestamps are stored in UTC
    const isToday = sql`(${onlineOrders.updatedAt} + interval '6 hours')::date = (now() at time zone 'utc' + interval '6 hours')::date`;
    const [rows, [today], [cancelledToday]] = await Promise.all([
      db
        .select({ status: onlineOrders.status, n: sql`count(*)`.mapWith(Number), total: sql`coalesce(sum(${onlineOrders.total}), 0)`.mapWith(Number) })
        .from(onlineOrders)
        .where(combineConditions([...mine, inArray(onlineOrders.status, ACTIVE_STATUSES)]))
        .groupBy(onlineOrders.status),
      db
        .select({
          n: sql`count(*)`.mapWith(Number),
          total: sql`coalesce(sum(${onlineOrders.total}), 0)`.mapWith(Number),
          delivery: sql`coalesce(sum(${onlineOrders.deliveryCharge}), 0)`.mapWith(Number),
        })
        .from(onlineOrders)
        .where(combineConditions([...mine, eq(onlineOrders.status, "completed"), isToday])),
      db
        .select({ n: sql`count(*)`.mapWith(Number) })
        .from(onlineOrders)
        .where(combineConditions([...mine, eq(onlineOrders.status, "cancelled"), isToday])),
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.status, r]));
    const r2 = (n) => Math.round(n * 100) / 100;
    res.json({
      success: true,
      data: {
        pending: by.pending?.n || 0,
        active: rows.reduce((a, r) => a + r.n, 0),
        today: {
          delivered: today?.n || 0,
          amount: r2(today?.total || 0),
          deliveryCharges: r2(today?.delivery || 0),
          cancelled: cancelledToday?.n || 0,
        },
        // cash the delivery person should bring back (orders on the way now)
        onTheWay: { orders: by.out_for_delivery?.n || 0, cashToCollect: r2(by.out_for_delivery?.total || 0) },
        readyForPickup: { orders: by.ready_for_pickup?.n || 0, cashToCollect: r2(by.ready_for_pickup?.total || 0) },
      },
    });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/online-orders/:id */
export const getOnlineOrder = async (req, res, next) => {
  try {
    const order = await loadOrder(req);
    const [member] = await db
      .select({ id: appCustomers.id, memberCode: appCustomers.memberCode, name: appCustomers.name, phone: appCustomers.phone })
      .from(appCustomers)
      .where(eq(appCustomers.id, order.appCustomerId));
    res.json({ success: true, data: { ...order, member: member || null, nextStatuses: nextStatuses(order.status, order.fulfillment) } });
  } catch (e) {
    next(e);
  }
};

/** pieces needed per medicine for an order */
const piecesNeeded = (items) => {
  const need = new Map();
  for (const i of items || []) {
    if (!i?.medicineId) continue;
    need.set(i.medicineId, (need.get(i.medicineId) || 0) + Number(i.piecesDeducted || i.quantity || 0));
  }
  return need;
};

/** take the order's medicines out of stock (inside a transaction); fails if any line is short */
const holdStock = async (tx, items) => {
  for (const [id, pieces] of piecesNeeded(items)) {
    if (!pieces) continue;
    const done = await tx
      .update(medicines)
      .set({ totalPieces: sql`${medicines.totalPieces} - ${pieces}` })
      .where(and(eq(medicines.id, id), sql`${medicines.totalPieces} >= ${pieces}`))
      .returning({ id: medicines.id });
    if (!done.length) {
      const [m] = await tx.select({ name: medicines.name, totalPieces: medicines.totalPieces }).from(medicines).where(eq(medicines.id, id));
      if (!m) throw ApiError.badRequest("A medicine in this order was deleted from stock. Cancel the order or call the customer.");
      throw ApiError.badRequest(`Not enough stock: ${m.name} has ${m.totalPieces} pcs, the order needs ${pieces}.`);
    }
  }
};

/** put the order's medicines back in stock (cancelled after confirm) */
const releaseStock = async (tx, items) => {
  for (const [id, pieces] of piecesNeeded(items)) {
    if (!pieces) continue;
    await tx.update(medicines).set({ totalPieces: sql`${medicines.totalPieces} + ${pieces}` }).where(eq(medicines.id, id));
  }
};

/** every line still has enough stock? (orders confirmed before stock was held are checked at delivery) */
const checkStock = async (items) => {
  const need = new Map();
  for (const i of items || []) need.set(i.medicineId, (need.get(i.medicineId) || 0) + Number(i.piecesDeducted || i.quantity || 0));
  const ids = [...need.keys()].filter(Boolean);
  if (!ids.length) return;
  const rows = await db.select({ id: medicines.id, name: medicines.name, totalPieces: medicines.totalPieces }).from(medicines).where(inArray(medicines.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [id, pieces] of need) {
    const m = byId.get(id);
    if (!m) throw ApiError.badRequest("A medicine in this order was deleted from stock. Cancel the order or call the customer.");
    if (pieces > Number(m.totalPieces || 0)) {
      throw ApiError.badRequest(`Not enough stock: ${m.name} has ${m.totalPieces} pcs, the order needs ${pieces}.`);
    }
  }
};

/** the customer's record in this pharmacy (made on first delivered order) */
const pharmacyCustomerFor = async (order, pharmacyId) => {
  const [existing] = await db
    .select()
    .from(pharmacyCustomers)
    .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), samePhone(pharmacyCustomers.phone, order.phone)))
    .limit(1);
  if (existing) return existing;
  const [member] = await db.select().from(appCustomers).where(eq(appCustomers.id, order.appCustomerId));
  const [created] = await db
    .insert(pharmacyCustomers)
    .values({
      id: generateId("cust"),
      pharmacyId,
      customerCode: member?.memberCode || null,
      name: order.customerName,
      phone: order.phone,
      address: order.deliveryAddress || member?.address || null,
      appMember: true,
      memberSince: new Date(),
    })
    .returning();
  return created;
};

/**
 * makes the normal sale invoice (adds to the patient's history and the accounts) through the POS code.
 * Delivery charge is part of the bill; stock is not taken again when it was held at confirm.
 */
const createSaleForOrder = (req, order, customer) =>
  new Promise((resolve, reject) => {
    const delivery = Number(order.deliveryCharge || 0);
    const total = (Number(order.subtotal) + delivery).toFixed(2);
    const fakeReq = {
      actor: req.actor,
      headers: {},
      query: {},
      params: {},
      internalSale: { source: "app", deliveryCharge: delivery, onlineOrderId: order.id, stockAlreadyTaken: Boolean(order.stockHeld) },
      body: {
        pharmacyId: order.pharmacyId,
        customerName: customer.name,
        phone: customer.phone,
        customerId: customer.id,
        memberId: customer.customerCode || undefined,
        isMember: true,
        hasPrescription: Boolean(order.prescriptionUrl),
        subtotal: Number(order.subtotal).toFixed(2),
        discountAmount: "0",
        discountPercentage: "0",
        grandTotal: total,
        paidAmount: total,
        paymentMethod: `Online order ${order.orderNo}`,
        sellerId: req.actor?.type === "pharmacy" ? req.actor.id : undefined,
        items: order.items,
      },
    };
    const fakeRes = {
      status() {
        return this;
      },
      json(body) {
        resolve(body?.data);
      },
    };
    createPharmacyInvoice(fakeReq, fakeRes, (err) => reject(err || new Error("Could not create the sale invoice.")));
  });

/**
 * @desc Move an order to its next step (or cancel it)
 * @route PATCH /api/v1/online-orders/:id/status  { status, reason? }
 */
export const updateOnlineOrderStatus = async (req, res, next) => {
  try {
    const order = await loadOrder(req);
    const target = String(req.body?.status || "");
    const allowed = nextStatuses(order.status, order.fulfillment);
    if (!allowed.includes(target)) {
      throw ApiError.badRequest(
        `This order is "${ORDER_STATUS[order.status]?.label || order.status}" — it can't be changed to "${ORDER_STATUS[target]?.label || target}".`
      );
    }
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (target === "cancelled" && !reason) throw ApiError.badRequest("Write why the order is cancelled (the customer will see it).");

    const now = new Date();
    const step = { status: target, at: now.toISOString(), by: req.actor?.name || "Pharmacy", byType: "pharmacy", ...(reason ? { note: reason } : {}) };
    const sameStatus = and(eq(onlineOrders.id, order.id), eq(onlineOrders.status, order.status));
    const conflict = () => ApiError.conflict("Someone else just changed this order. Refresh and try again.");

    let updated;
    if (target === "confirmed") {
      // keep the medicines aside for this order now
      updated = await db.transaction(async (tx) => {
        await holdStock(tx, order.items);
        const [row] = await tx
          .update(onlineOrders)
          .set({ status: target, stockHeld: true, timeline: [...(order.timeline || []), step], updatedAt: now })
          .where(sameStatus)
          .returning();
        if (!row) throw conflict();
        return row;
      });
    } else if (target === "cancelled") {
      updated = await db.transaction(async (tx) => {
        if (order.stockHeld) await releaseStock(tx, order.items);
        const [row] = await tx
          .update(onlineOrders)
          .set({ status: target, stockHeld: false, cancelReason: reason, timeline: [...(order.timeline || []), step], updatedAt: now })
          .where(sameStatus)
          .returning();
        if (!row) throw conflict();
        return row;
      });
    } else if (target === "completed") {
      if (!order.stockHeld) await checkStock(order.items);
      // claim the order first so two people can't both make an invoice
      const [claimed] = await db
        .update(onlineOrders)
        .set({ status: target, timeline: [...(order.timeline || []), step], updatedAt: now })
        .where(sameStatus)
        .returning();
      if (!claimed) throw conflict();
      let invoice;
      try {
        const customer = await pharmacyCustomerFor(order, order.pharmacyId);
        invoice = await createSaleForOrder(req, order, customer);
      } catch (err) {
        // undo the claim so the order can be tried again
        await db.update(onlineOrders).set({ status: order.status, timeline: order.timeline || [], updatedAt: new Date() }).where(eq(onlineOrders.id, order.id));
        throw err;
      }
      [updated] = await db
        .update(onlineOrders)
        .set({ invoiceId: invoice?.id || null, invoiceNo: invoice?.invoiceNo || null, updatedAt: new Date() })
        .where(eq(onlineOrders.id, order.id))
        .returning();
    } else {
      [updated] = await db
        .update(onlineOrders)
        .set({ status: target, timeline: [...(order.timeline || []), step], updatedAt: now })
        .where(sameStatus)
        .returning();
      if (!updated) throw conflict();
    }

    notifyCustomer(order.appCustomerId, {
      ...customerMessage(updated, target),
      data: { type: "order_status", orderId: order.id, status: target, url: `/customer/order/${order.id}` },
    });

    res.json({
      success: true,
      message:
        target === "completed"
          ? `Order #${order.orderNo} delivered. Sale ${updated.invoiceNo || ""} was added to the sales history.`
          : target === "confirmed"
            ? `Order #${order.orderNo} confirmed. Its medicines are kept aside (taken out of stock).`
            : target === "cancelled" && order.stockHeld
              ? `Order #${order.orderNo} cancelled. Its medicines went back to stock.`
              : `Order #${order.orderNo}: ${ORDER_STATUS[target].label}.`,
      data: { ...updated, nextStatuses: nextStatuses(updated.status, updated.fulfillment) },
    });
  } catch (e) {
    next(e);
  }
};

const settingsView = (p) => ({
  pharmacyId: p.id,
  name: p.name,
  isMainBranch: Boolean(p.isMainBranch),
  onlineOrdersEnabled: Boolean(p.onlineOrdersEnabled),
  deliveryEnabled: Boolean(p.deliveryEnabled),
  pickupEnabled: Boolean(p.pickupEnabled),
  deliveryCharge: Number(p.deliveryCharge || 0),
});

/** @route GET /api/v1/online-orders/settings */
export const getOnlineOrderSettings = async (req, res, next) => {
  try {
    const pid = scopePharmacyId(req);
    const [p] = pid ? await db.select().from(pharmacies).where(eq(pharmacies.id, pid)) : await db.select().from(pharmacies).where(eq(pharmacies.isMainBranch, true));
    if (!p) throw ApiError.notFound("Pharmacy not found.");
    res.json({ success: true, data: settingsView(p) });
  } catch (e) {
    next(e);
  }
};

/** @route PUT /api/v1/online-orders/settings  { onlineOrdersEnabled?, deliveryEnabled?, pickupEnabled?, deliveryCharge? } (owner / manager) */
export const updateOnlineOrderSettings = async (req, res, next) => {
  try {
    const pid = scopePharmacyId(req);
    if (!pid) throw ApiError.badRequest("Choose a pharmacy (?pharmacyId=).");
    const b = req.body || {};
    const updates = { updatedAt: new Date() };
    for (const k of ["onlineOrdersEnabled", "deliveryEnabled", "pickupEnabled"]) {
      if (b[k] !== undefined) updates[k] = Boolean(b[k]);
    }
    if (b.deliveryCharge !== undefined) {
      const n = Number(b.deliveryCharge);
      if (!Number.isFinite(n) || n < 0 || n > 100000) throw ApiError.badRequest("Delivery charge must be 0 or more.");
      updates.deliveryCharge = n.toFixed(2);
    }
    const [p] = await db.update(pharmacies).set(updates).where(eq(pharmacies.id, pid)).returning();
    res.json({ success: true, message: "Online order settings saved.", data: settingsView(p) });
  } catch (e) {
    next(e);
  }
};
