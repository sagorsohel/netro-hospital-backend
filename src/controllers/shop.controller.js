import { and, asc, desc, eq, gt, gte, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { medicines, onlineOrders, pharmacies, appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { notifyPharmacyStaff, NEW_ORDER_PUSH } from "../utils/push.js";
import { quoteDelivery, pricingFrom } from "../utils/deliveryPricing.js";
import { reverseGeocode, searchPlaces, validPoint } from "../utils/geo.js";
import { logOrderEvent } from "../utils/orderEvents.js";
import { ACTIVE_STATUSES } from "../utils/orderFlow.js";

/**
 * Customer app shop: members browse in-stock medicines and order from the MAIN BRANCH.
 * (Medicine stock is shared, so the shop shows the same medicines the pharmacy sells.)
 */

const money = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
const todayYmd = () => {
  // Bangladesh date, so a medicine that expires today is not sold
  const d = new Date(Date.now() + 6 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
};

/** the main branch that receives online orders, with its order settings */
export const getMainBranch = async () => {
  const [p] = await db
    .select({
      id: pharmacies.id,
      name: pharmacies.name,
      address: pharmacies.address,
      phone: pharmacies.phone,
      isActive: pharmacies.isActive,
      onlineOrdersEnabled: pharmacies.onlineOrdersEnabled,
      deliveryEnabled: pharmacies.deliveryEnabled,
      pickupEnabled: pharmacies.pickupEnabled,
      deliveryCharge: pharmacies.deliveryCharge,
      latitude: pharmacies.latitude,
      longitude: pharmacies.longitude,
      deliveryPricingMode: pharmacies.deliveryPricingMode,
      deliveryBaseCharge: pharmacies.deliveryBaseCharge,
      deliveryBaseKm: pharmacies.deliveryBaseKm,
      deliveryPerKmRate: pharmacies.deliveryPerKmRate,
      deliveryMinCharge: pharmacies.deliveryMinCharge,
      deliveryMaxKm: pharmacies.deliveryMaxKm,
      deliveryRoadFactor: pharmacies.deliveryRoadFactor,
    })
    .from(pharmacies)
    .where(eq(pharmacies.isMainBranch, true))
    .limit(1);
  return p && p.isActive ? p : null;
};

const pricingView = (p) => {
  const pr = pricingFrom(p);
  return {
    mode: pr.mode,
    baseCharge: pr.baseCharge,
    baseKm: pr.baseKm,
    perKmRate: pr.perKmRate,
    minCharge: pr.minCharge,
    maxKm: pr.maxKm,
    // the app asks for a map location only when the price depends on it
    needsLocation: pr.mode === "per_km" && Boolean(pr.pharmacyLocation),
  };
};

const shopInfo = (p) =>
  p
    ? {
        pharmacy: {
          id: p.id,
          name: p.name,
          address: p.address,
          phone: p.phone,
          location: p.latitude !== null && p.longitude !== null ? { lat: money(p.latitude), lng: money(p.longitude) } : null,
        },
        deliveryPricing: pricingView(p),
        ordersEnabled: Boolean(p.onlineOrdersEnabled) && (p.deliveryEnabled || p.pickupEnabled),
        deliveryEnabled: Boolean(p.deliveryEnabled),
        pickupEnabled: Boolean(p.pickupEnabled),
        // flat mode: the charge; per km: the lowest charge ("from ৳30") until the app gets a quote
        deliveryCharge: p.deliveryPricingMode === "per_km" ? Math.max(money(p.deliveryBaseCharge), money(p.deliveryMinCharge)) : money(p.deliveryCharge),
        message: p.onlineOrdersEnabled ? null : "The pharmacy is not taking online orders right now.",
      }
    : { pharmacy: null, ordersEnabled: false, deliveryEnabled: false, pickupEnabled: false, deliveryCharge: 0, deliveryPricing: null, message: "Online ordering is not open yet." };

const pointFrom = (b) => ({ lat: Number(b?.lat ?? b?.deliveryLat), lng: Number(b?.lng ?? b?.deliveryLng) });

/**
 * @desc How far is this point from the pharmacy, and what is the delivery charge
 * @route POST /api/v1/shop/delivery-quote  { lat, lng }
 */
export const getDeliveryQuote = async (req, res, next) => {
  try {
    const branch = await getMainBranch();
    if (!branch) throw ApiError.badRequest("Online ordering is not open yet.");
    const point = pointFrom(req.body);
    if (!validPoint(point)) throw ApiError.badRequest("Pick your location on the map.");
    const q = await quoteDelivery(branch, point);
    res.json({
      success: true,
      data: { deliverable: q.deliverable, charge: q.charge, distanceKm: q.distanceKm, mode: q.mode, message: q.message || null },
    });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/shop/geo/search?q=  places for the map's search box (Bangladesh) */
export const geoSearch = async (req, res, next) => {
  try {
    res.json({ success: true, data: await searchPlaces(req.query.q) });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/shop/geo/reverse?lat&lng  address text for a pin */
export const geoReverse = async (req, res, next) => {
  try {
    const point = pointFrom(req.query);
    if (!validPoint(point)) throw ApiError.badRequest("Invalid location.");
    res.json({ success: true, data: await reverseGeocode(point.lat, point.lng) });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/shop/info */
export const getShopInfo = async (req, res, next) => {
  try {
    res.json({ success: true, data: shopInfo(await getMainBranch()) });
  } catch (e) {
    next(e);
  }
};

// what a customer may see about a medicine
const shopColumns = {
  id: medicines.id,
  name: medicines.name,
  generic: medicines.generic,
  category: medicines.category,
  unitSellingPrice: medicines.unitSellingPrice,
  stripSellingPrice: medicines.stripSellingPrice,
  quantityPerStrip: medicines.quantityPerStrip,
  piecePerPacket: medicines.piecePerPacket,
  smallestUnit: medicines.smallestUnit,
  subPackaging: medicines.subPackaging,
  totalPieces: medicines.totalPieces,
  minThresholdPieces: medicines.minThresholdPieces,
  imageUrl: medicines.imageUrl,
  dosageRule: medicines.dosageRule,
  dosageInstruction: medicines.dosageInstruction,
  expiryDate: medicines.expiryDate,
};
const piecesPerStrip = (m) => Math.max(1, Number(m.quantityPerStrip || m.piecePerPacket || 1));
const forCustomer = (m) => ({
  id: m.id,
  name: m.name,
  generic: m.generic,
  category: m.category,
  unit: m.smallestUnit || "Piece",
  strip: m.subPackaging || "Strip",
  perStrip: piecesPerStrip(m),
  piecePrice: money(m.unitSellingPrice),
  stripPrice: money(m.stripSellingPrice) || money(m.unitSellingPrice) * piecesPerStrip(m),
  available: Number(m.totalPieces || 0),
  lowStock: Number(m.totalPieces || 0) <= Number(m.minThresholdPieces || 0),
  imageUrl: m.imageUrl || null,
  dosage: m.dosageRule ? `${m.dosageRule}${m.dosageInstruction ? ` · ${m.dosageInstruction}` : ""}` : null,
});

/**
 * @desc In-stock, not-expired medicines (search by name / generic, filter by category)
 * @route GET /api/v1/shop/medicines?search&category&page&limit
 */
export const getShopMedicines = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query, 20);
    const conditions = [gt(medicines.totalPieces, 0), gte(medicines.expiryDate, todayYmd())];
    const search = String(req.query.search || "").trim();
    if (search) conditions.push(or(ilike(medicines.name, `%${search}%`), ilike(medicines.generic, `%${search}%`)));
    if (req.query.category && req.query.category !== "all") conditions.push(eq(medicines.category, String(req.query.category)));
    const where = combineConditions(conditions);
    const [rows, [{ total }]] = await Promise.all([
      db.select(shopColumns).from(medicines).where(where).orderBy(asc(medicines.name)).limit(limit).offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(medicines).where(where),
    ]);
    res.json({ success: true, data: rows.map(forCustomer), pagination: buildPaginationMeta(total, page, limit) });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/shop/categories  (categories that have something in stock) */
export const getShopCategories = async (req, res, next) => {
  try {
    const rows = await db
      .select({ category: medicines.category, count: sql`count(*)`.mapWith(Number) })
      .from(medicines)
      .where(and(gt(medicines.totalPieces, 0), gte(medicines.expiryDate, todayYmd())))
      .groupBy(medicines.category)
      .orderBy(asc(medicines.category));
    res.json({ success: true, data: rows });
  } catch (e) {
    next(e);
  }
};

const orderNumber = () => {
  const d = new Date(Date.now() + 6 * 3600 * 1000);
  const ymd = d.toISOString().slice(2, 10).replace(/-/g, "");
  return `ON-${ymd}-${Math.floor(1000 + Math.random() * 9000)}`;
};

/**
 * @desc Place an order to the main branch (prices and stock are checked here, not trusted from the app)
 * @route POST /api/v1/shop/orders
 * body: { items: [{ medicineId, unitType: "piece"|"strip", quantity }], fulfillment: "delivery"|"pickup",
 *         deliveryAddress?, note?, prescriptionUrl? }
 */
export const createOrder = async (req, res, next) => {
  try {
    const c = req.customer;
    const branch = await getMainBranch();
    const info = shopInfo(branch);
    if (!branch || !info.ordersEnabled) throw ApiError.badRequest(info.message || "Online ordering is closed right now.");

    const fulfillment = req.body?.fulfillment === "pickup" ? "pickup" : "delivery";
    if (fulfillment === "delivery" && !info.deliveryEnabled) throw ApiError.badRequest("Home delivery is not available right now. Choose pickup.");
    if (fulfillment === "pickup" && !info.pickupEnabled) throw ApiError.badRequest("Pickup is not available right now. Choose home delivery.");
    const address = String(req.body?.deliveryAddress || "").trim().slice(0, 500);
    if (fulfillment === "delivery" && address.length < 5) throw ApiError.badRequest("Write your delivery address.");

    // delivery charge is worked out here from the map location — never taken from the app
    const point = pointFrom(req.body);
    const hasPoint = validPoint(point);
    let quote = null;
    if (fulfillment === "delivery") {
      if (info.deliveryPricing.needsLocation && !hasPoint) throw ApiError.badRequest("Pick your delivery location on the map.");
      quote = await quoteDelivery(branch, hasPoint ? point : null);
      if (!quote.deliverable) throw ApiError.badRequest(quote.message || "Home delivery is not available to this location. Choose pickup.");
    }

    const asked = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!asked.length) throw ApiError.badRequest("Your cart is empty.");
    if (asked.length > 50) throw ApiError.badRequest("Too many items in one order (max 50).");

    // no spam: at most 5 open orders per customer
    const [{ open }] = await db
      .select({ open: sql`count(*)`.mapWith(Number) })
      .from(onlineOrders)
      .where(and(eq(onlineOrders.appCustomerId, c.id), inArray(onlineOrders.status, ACTIVE_STATUSES)));
    if (open >= 5) throw ApiError.badRequest("You already have 5 open orders. Please wait until they are delivered.");

    const ids = [...new Set(asked.map((i) => String(i.medicineId || "")).filter(Boolean))];
    const meds = ids.length ? await db.select(shopColumns).from(medicines).where(inArray(medicines.id, ids)) : [];
    const byId = new Map(meds.map((m) => [m.id, m]));
    const today = todayYmd();
    const needPieces = new Map();

    const items = asked.map((i) => {
      const m = byId.get(String(i.medicineId));
      if (!m) throw ApiError.badRequest("A medicine in your cart is no longer available. Please refresh the shop.");
      if (m.expiryDate < today) throw ApiError.badRequest(`${m.name} is no longer available.`);
      const qty = Math.floor(Number(i.quantity));
      if (!Number.isFinite(qty) || qty < 1 || qty > 1000) throw ApiError.badRequest(`Check the quantity of ${m.name}.`);
      const unitType = i.unitType === "strip" ? "strip" : "piece";
      const view = forCustomer(m);
      const per = unitType === "strip" ? view.perStrip : 1;
      const pieces = qty * per;
      needPieces.set(m.id, (needPieces.get(m.id) || 0) + pieces);
      const unitPrice = unitType === "strip" ? view.stripPrice : view.piecePrice;
      return {
        medicineId: m.id,
        name: m.name,
        generic: m.generic,
        category: m.category,
        unitType,
        quantity: qty,
        unitPrice: Number(unitPrice.toFixed(2)),
        totalPrice: Number((unitPrice * qty).toFixed(2)),
        piecePerPacket: view.perStrip,
        piecesDeducted: pieces,
      };
    });
    for (const [id, pieces] of needPieces) {
      const m = byId.get(id);
      if (pieces > Number(m.totalPieces || 0)) {
        throw ApiError.badRequest(`Only ${m.totalPieces} ${forCustomer(m).unit.toLowerCase()}(s) of ${m.name} are in stock.`);
      }
    }

    const subtotal = Number(items.reduce((a, i) => a + i.totalPrice, 0).toFixed(2));
    const deliveryCharge = fulfillment === "delivery" ? Number(quote?.charge || 0) : 0;
    const now = new Date();
    const [order] = await db
      .insert(onlineOrders)
      .values({
        id: generateId("ord"),
        orderNo: orderNumber(),
        appCustomerId: c.id,
        pharmacyId: branch.id,
        customerName: c.name,
        phone: c.phone,
        status: "pending",
        fulfillment,
        deliveryAddress: fulfillment === "delivery" ? address : null,
        deliveryLat: fulfillment === "delivery" && hasPoint ? point.lat.toFixed(7) : null,
        deliveryLng: fulfillment === "delivery" && hasPoint ? point.lng.toFixed(7) : null,
        distanceKm: fulfillment === "delivery" && quote?.distanceKm !== null && quote?.distanceKm !== undefined ? Number(quote.distanceKm).toFixed(2) : null,
        deliveryRateSnapshot: fulfillment === "delivery" ? { ...quote.snapshot, source: quote.source } : null,
        note: String(req.body?.note || "").trim().slice(0, 500) || null,
        prescriptionUrl: /^https?:\/\//.test(String(req.body?.prescriptionUrl || "")) ? String(req.body.prescriptionUrl).slice(0, 500) : null,
        items,
        subtotal: subtotal.toFixed(2),
        deliveryCharge: deliveryCharge.toFixed(2),
        total: (subtotal + deliveryCharge).toFixed(2),
        paymentMethod: "Cash on delivery",
        timeline: [{ status: "pending", at: now.toISOString(), by: c.name, byType: "customer" }],
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    logOrderEvent(order, "placed", { type: "customer", id: c.id, name: c.name });

    // remember where this customer lives, so the map opens there next time
    if (fulfillment === "delivery" && hasPoint) {
      db.update(appCustomers)
        .set({ latitude: point.lat.toFixed(7), longitude: point.lng.toFixed(7), address, updatedAt: now })
        .where(eq(appCustomers.id, c.id))
        .catch(() => {});
    }

    const km = order.distanceKm ? ` · ${Number(order.distanceKm).toFixed(1)} km` : "";
    notifyPharmacyStaff(branch.id, {
      title: "নতুন অর্ডার এসেছে 🛒",
      body: `${c.name} · ${items.length} item${items.length > 1 ? "s" : ""} · ৳${Number(order.total).toFixed(0)} (${fulfillment === "pickup" ? "pickup" : "delivery"}${km})`,
      data: { type: "online_order", orderId: order.id, orderNo: order.orderNo, url: `/pharmacy/order/${order.id}` },
      ...NEW_ORDER_PUSH,
    });

    res.status(201).json({ success: true, message: `Order #${order.orderNo} placed.`, data: order });
  } catch (e) {
    next(e);
  }
};

/** @route GET /api/v1/shop/orders?status=active|past */
export const getMyOrders = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query, 20);
    const conditions = [eq(onlineOrders.appCustomerId, req.customer.id)];
    if (req.query.status === "active") conditions.push(inArray(onlineOrders.status, ACTIVE_STATUSES));
    if (req.query.status === "past") conditions.push(inArray(onlineOrders.status, ["completed", "cancelled"]));
    const where = combineConditions(conditions);
    const [rows, [{ total }]] = await Promise.all([
      db.select().from(onlineOrders).where(where).orderBy(desc(onlineOrders.createdAt)).limit(limit).offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(onlineOrders).where(where),
    ]);
    res.json({ success: true, data: rows, pagination: buildPaginationMeta(total, page, limit) });
  } catch (e) {
    next(e);
  }
};

const loadMyOrder = async (req) => {
  const [o] = await db
    .select()
    .from(onlineOrders)
    .where(and(eq(onlineOrders.id, String(req.params.id)), eq(onlineOrders.appCustomerId, req.customer.id)));
  if (!o) throw ApiError.notFound("Order not found.");
  return o;
};

/** @route GET /api/v1/shop/orders/:id */
export const getMyOrder = async (req, res, next) => {
  try {
    const order = await loadMyOrder(req);
    const [branch] = await db
      .select({ id: pharmacies.id, name: pharmacies.name, address: pharmacies.address, phone: pharmacies.phone })
      .from(pharmacies)
      .where(eq(pharmacies.id, order.pharmacyId));
    res.json({ success: true, data: { ...order, pharmacy: branch || null } });
  } catch (e) {
    next(e);
  }
};

/** @route POST /api/v1/shop/orders/:id/cancel  { reason? }  (only while still waiting) */
export const cancelMyOrder = async (req, res, next) => {
  try {
    const order = await loadMyOrder(req);
    if (order.status !== "pending") {
      throw ApiError.badRequest("This order is already being prepared and can't be cancelled here. Please call the pharmacy.");
    }
    const reason = String(req.body?.reason || "").trim().slice(0, 300) || "Cancelled by customer";
    const now = new Date();
    const [updated] = await db
      .update(onlineOrders)
      .set({
        status: "cancelled",
        cancelReason: reason,
        timeline: [...(order.timeline || []), { status: "cancelled", at: now.toISOString(), by: req.customer.name, byType: "customer", note: reason }],
        updatedAt: now,
      })
      .where(eq(onlineOrders.id, order.id))
      .returning();
    logOrderEvent(order, "cancelled", { type: "customer", id: req.customer.id, name: req.customer.name }, reason);
    notifyPharmacyStaff(order.pharmacyId, {
      title: "Order cancelled by customer",
      body: `#${order.orderNo} · ${order.customerName}: ${reason}`,
      data: { type: "online_order", orderId: order.id, url: `/pharmacy/order/${order.id}` },
    });
    res.json({ success: true, message: "Order cancelled.", data: updated });
  } catch (e) {
    next(e);
  }
};
