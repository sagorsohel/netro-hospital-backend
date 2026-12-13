import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { pharmacyCustomerPayments, pharmacyInvoices, pharmacyUsers, staffCashHandovers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { generateId } from "../utils/generateId.js";

/**
 * Staff sales history: each staff member's sales per day (Dhaka time), the cash they took
 * (cash sales + due collected) and whether they gave it to the owner.
 *  - owner, manager and hospital admins see everyone; other staff see only their own days
 *  - only the owner or a hospital admin can record a handover
 */

const DHAKA_MIN = 6 * 60;
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const resolvePharmacyId = (req) => Number(req.actor?.pharmacyId || Number(req.query?.pharmacyId) || Number(req.body?.pharmacyId) || 1001);
const localDay = (date) => new Date(new Date(date).getTime() + DHAKA_MIN * 60000).toISOString().slice(0, 10);
const todayDhaka = () => localDay(new Date());
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** start of a Dhaka day as a UTC moment */
const dayStart = (ymd) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() - DHAKA_MIN * 60000);

/** who sees everyone / who may record the handover */
export const seesAllStaff = (actor) => actor?.type === "admin" || actor?.role === "owner" || actor?.role === "manager";
export const canRecordHandover = (actor) => actor?.type === "admin" || actor?.role === "owner";

/** cash in hand? (cash at the counter, or cash on delivery for app orders) */
const isCash = (method) => {
  const m = String(method || "").trim().toLowerCase();
  return !m || m === "cash" || m.startsWith("cash") || m.startsWith("online order");
};
const methodLabel = (method) => {
  const m = String(method || "").trim();
  if (!m || /^cash/i.test(m)) return "Cash";
  if (/^online order/i.test(m)) return "Cash (app order)";
  return m;
};

const statusOf = (cash, received) => {
  if (received === null) return cash > 0.009 ? "pending" : "nothing";
  if (received + 0.009 >= cash) return "received";
  return "partial";
};

/**
 * @desc Daily sales per staff + cash handover
 * @route GET /api/v1/pharmacy-reports/staff-sales?from=YYYY-MM-DD&to=YYYY-MM-DD&sellerId=&status=pending|partial|received|nothing
 */
export const getStaffSales = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const today = todayDhaka();
    const to = YMD.test(String(req.query.to || "")) ? String(req.query.to) : today;
    const from = YMD.test(String(req.query.from || "")) ? String(req.query.from) : addDays(to, -6);
    if (from > to) throw ApiError.badRequest("The 'from' date is after the 'to' date.");
    if (addDays(from, 92) <= to) throw ApiError.badRequest("Choose at most 3 months at a time.");

    const all = seesAllStaff(req.actor);
    // staff who can't see everyone only get their own days
    const onlySeller = all ? (req.query.sellerId ? String(req.query.sellerId) : null) : String(req.actor?.id || "-");
    const start = dayStart(from);
    const end = dayStart(addDays(to, 1));

    const invConds = [
      eq(pharmacyInvoices.pharmacyId, pharmacyId),
      gte(pharmacyInvoices.createdAt, start),
      lt(pharmacyInvoices.createdAt, end),
    ];
    if (onlySeller === "none") invConds.push(sql`${pharmacyInvoices.sellerId} IS NULL`);
    else if (onlySeller) invConds.push(eq(pharmacyInvoices.sellerId, onlySeller));

    const payConds = [eq(pharmacyCustomerPayments.pharmacyId, pharmacyId), gte(pharmacyCustomerPayments.paymentDate, from), lte(pharmacyCustomerPayments.paymentDate, to)];
    if (onlySeller === "none") payConds.push(sql`${pharmacyCustomerPayments.createdById} IS NULL`);
    else if (onlySeller) payConds.push(eq(pharmacyCustomerPayments.createdById, onlySeller));

    const hoConds = [eq(staffCashHandovers.pharmacyId, pharmacyId), gte(staffCashHandovers.saleDate, from), lte(staffCashHandovers.saleDate, to)];
    if (onlySeller) hoConds.push(eq(staffCashHandovers.sellerId, onlySeller));

    const [invoices, payments, handovers, staff] = await Promise.all([
      db
        .select({
          sellerId: pharmacyInvoices.sellerId,
          sellerName: pharmacyInvoices.sellerName,
          sellerRole: pharmacyInvoices.sellerRole,
          grandTotal: pharmacyInvoices.grandTotal,
          discountAmount: pharmacyInvoices.discountAmount,
          paidAmount: pharmacyInvoices.paidAmount,
          dueAmount: pharmacyInvoices.dueAmount,
          paymentMethod: pharmacyInvoices.paymentMethod,
          source: pharmacyInvoices.source,
          status: pharmacyInvoices.status,
          createdAt: pharmacyInvoices.createdAt,
        })
        .from(pharmacyInvoices)
        .where(and(...invConds)),
      db
        .select({
          createdById: pharmacyCustomerPayments.createdById,
          createdByName: pharmacyCustomerPayments.createdByName,
          paymentDate: pharmacyCustomerPayments.paymentDate,
          amount: pharmacyCustomerPayments.amount,
          paymentMethod: pharmacyCustomerPayments.paymentMethod,
        })
        .from(pharmacyCustomerPayments)
        .where(and(...payConds)),
      db.select().from(staffCashHandovers).where(and(...hoConds)),
      db
        .select({ id: pharmacyUsers.id, name: pharmacyUsers.name, role: pharmacyUsers.role, isActive: pharmacyUsers.isActive })
        .from(pharmacyUsers)
        .where(eq(pharmacyUsers.pharmacyId, pharmacyId)),
    ]);

    const staffById = new Map(staff.map((s) => [String(s.id), s]));
    const rows = new Map();
    const rowFor = (date, sellerId, sellerName, sellerRole) => {
      const id = sellerId ? String(sellerId) : "none";
      const key = `${date}|${id}`;
      if (!rows.has(key)) {
        const u = staffById.get(id);
        rows.set(key, {
          date,
          sellerId: id,
          sellerName: u?.name || sellerName || (id === "none" ? "Not recorded" : "Unknown"),
          sellerRole: u?.role || sellerRole || null,
          invoices: 0,
          appOrders: 0,
          sales: 0,
          discount: 0,
          paid: 0,
          due: 0,
          cashSales: 0,
          dueCollected: 0,
          dueCollectedCash: 0,
          methods: {},
        });
      }
      return rows.get(key);
    };

    for (const inv of invoices) {
      if (String(inv.status || "").toLowerCase() === "cancelled") continue;
      const row = rowFor(localDay(inv.createdAt), inv.sellerId, inv.sellerName, inv.sellerRole);
      const paid = money(inv.paidAmount ?? inv.grandTotal);
      row.invoices += 1;
      if (inv.source === "app" || /^online order/i.test(String(inv.paymentMethod || ""))) row.appOrders += 1;
      row.sales += money(inv.grandTotal);
      row.discount += money(inv.discountAmount);
      row.paid += paid;
      row.due += money(inv.dueAmount);
      if (isCash(inv.paymentMethod)) row.cashSales += paid;
      const label = methodLabel(inv.paymentMethod);
      row.methods[label] = (row.methods[label] || 0) + paid;
    }
    for (const p of payments) {
      const row = rowFor(p.paymentDate, p.createdById, p.createdByName, null);
      const amt = money(p.amount);
      row.dueCollected += amt;
      if (isCash(p.paymentMethod)) row.dueCollectedCash += amt;
      else {
        const label = `${methodLabel(p.paymentMethod)} (due)`;
        row.methods[label] = (row.methods[label] || 0) + amt;
      }
    }
    const hoByKey = new Map(handovers.map((h) => [`${h.saleDate}|${h.sellerId}`, h]));
    // a handover with no sales left that day (e.g. a sale was deleted) still shows
    for (const h of handovers) if (!rows.has(`${h.saleDate}|${h.sellerId}`)) rowFor(h.saleDate, h.sellerId, h.sellerName, null);

    let list = [...rows.values()].map((r) => {
      const h = hoByKey.get(`${r.date}|${r.sellerId}`) || null;
      const cashToHandOver = r2(r.cashSales + r.dueCollectedCash);
      const received = h ? money(h.amount) : null;
      const status = statusOf(cashToHandOver, received);
      return {
        date: r.date,
        sellerId: r.sellerId,
        sellerName: r.sellerName,
        sellerRole: r.sellerRole,
        invoices: r.invoices,
        appOrders: r.appOrders,
        sales: r2(r.sales),
        discount: r2(r.discount),
        paid: r2(r.paid),
        due: r2(r.due),
        cashSales: r2(r.cashSales),
        dueCollected: r2(r.dueCollected),
        methods: Object.entries(r.methods)
          .map(([method, amount]) => ({ method, amount: r2(amount) }))
          .sort((a, b) => b.amount - a.amount),
        cashToHandOver,
        received: received === null ? null : r2(received),
        short: received === null ? cashToHandOver : r2(Math.max(0, cashToHandOver - received)),
        extra: received === null ? 0 : r2(Math.max(0, received - cashToHandOver)),
        status,
        handover: h
          ? { note: h.note, receivedByName: h.receivedByName, receivedAt: h.receivedAt, updatedAt: h.updatedAt }
          : null,
      };
    });

    const statusFilter = String(req.query.status || "");
    if (["pending", "partial", "received", "nothing"].includes(statusFilter)) {
      list = list.filter((r) => (statusFilter === "pending" ? r.status === "pending" || r.status === "partial" : r.status === statusFilter));
    }
    list.sort((a, b) => (a.date === b.date ? a.sellerName.localeCompare(b.sellerName) : b.date.localeCompare(a.date)));

    // per-staff totals for the period
    const byStaff = new Map();
    for (const r of list) {
      const s = byStaff.get(r.sellerId) || { sellerId: r.sellerId, sellerName: r.sellerName, sellerRole: r.sellerRole, days: 0, invoices: 0, sales: 0, cashToHandOver: 0, received: 0, short: 0, pendingDays: 0 };
      s.days += 1;
      s.invoices += r.invoices;
      s.sales += r.sales;
      s.cashToHandOver += r.cashToHandOver;
      s.received += r.received || 0;
      s.short += r.short;
      if (r.status === "pending" || r.status === "partial") s.pendingDays += 1;
      byStaff.set(r.sellerId, s);
    }
    const sum = (k) => r2(list.reduce((a, r) => a + (r[k] || 0), 0));

    res.json({
      success: true,
      data: {
        from,
        to,
        today,
        canUpdate: canRecordHandover(req.actor),
        seesAll: all,
        rows: list,
        staffTotals: [...byStaff.values()]
          .map((s) => ({ ...s, sales: r2(s.sales), cashToHandOver: r2(s.cashToHandOver), received: r2(s.received), short: r2(s.short) }))
          .sort((a, b) => b.sales - a.sales),
        totals: {
          invoices: list.reduce((a, r) => a + r.invoices, 0),
          sales: sum("sales"),
          paid: sum("paid"),
          due: sum("due"),
          dueCollected: sum("dueCollected"),
          cashToHandOver: sum("cashToHandOver"),
          received: sum("received"),
          short: sum("short"),
          pendingDays: list.filter((r) => r.status === "pending" || r.status === "partial").length,
        },
        // for the staff filter
        staff: all
          ? staff.map((s) => ({ id: String(s.id), name: s.name, role: s.role, isActive: s.isActive })).sort((a, b) => a.name.localeCompare(b.name))
          : [],
      },
    });
  } catch (e) {
    next(e);
  }
};

/**
 * @desc Record that a staff member gave a day's cash to the owner (owner / hospital admin only).
 *       amount = what was received; received:false removes the record (back to "not given").
 * @route PUT /api/v1/pharmacy-reports/staff-sales/handover  { sellerId, date, amount, note, received }
 */
export const saveHandover = async (req, res, next) => {
  try {
    if (!canRecordHandover(req.actor)) throw ApiError.forbidden("Only the owner or an admin can update this.");
    const pharmacyId = resolvePharmacyId(req);
    const sellerId = String(req.body?.sellerId || "").trim();
    const date = String(req.body?.date || "");
    if (!sellerId) throw ApiError.badRequest("Choose the staff member.");
    if (!YMD.test(date)) throw ApiError.badRequest("Date must look like 2026-12-13.");
    if (date > todayDhaka()) throw ApiError.badRequest("That day has not come yet.");

    const where = and(eq(staffCashHandovers.pharmacyId, pharmacyId), eq(staffCashHandovers.sellerId, sellerId), eq(staffCashHandovers.saleDate, date));
    if (req.body?.received === false) {
      await db.delete(staffCashHandovers).where(where);
      return res.json({ success: true, message: "Marked as not given yet." });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount < 0) throw ApiError.badRequest("Write the amount received (0 or more).");
    if (amount > 100000000) throw ApiError.badRequest("Amount is too large.");
    const note = String(req.body?.note || "").trim().slice(0, 300) || null;
    const expected = req.body?.expectedAmount === undefined ? null : Number(req.body.expectedAmount);

    let sellerName = null;
    if (sellerId !== "none") {
      const [u] = await db.select({ name: pharmacyUsers.name, pharmacyId: pharmacyUsers.pharmacyId }).from(pharmacyUsers).where(eq(pharmacyUsers.id, sellerId));
      if (u && Number(u.pharmacyId) !== pharmacyId) throw ApiError.badRequest("This staff member belongs to another pharmacy.");
      sellerName = u?.name || req.body?.sellerName || null;
    } else sellerName = "Not recorded";

    const now = new Date();
    const values = {
      amount: amount.toFixed(2),
      expectedAmount: Number.isFinite(expected) ? Number(expected).toFixed(2) : null,
      note,
      receivedById: req.actor?.id ? String(req.actor.id) : null,
      receivedByName: req.actor?.name || null,
      updatedAt: now,
    };
    const [existing] = await db.select({ id: staffCashHandovers.id }).from(staffCashHandovers).where(where);
    if (existing) await db.update(staffCashHandovers).set(values).where(eq(staffCashHandovers.id, existing.id));
    else {
      await db
        .insert(staffCashHandovers)
        .values({ id: generateId("sho"), pharmacyId, sellerId, sellerName, saleDate: date, receivedAt: now, ...values })
        .onConflictDoUpdate({ target: [staffCashHandovers.pharmacyId, staffCashHandovers.sellerId, staffCashHandovers.saleDate], set: values });
    }
    res.json({ success: true, message: `Saved: ৳${amount.toFixed(2)} received from ${sellerName || "staff"} for ${date}.` });
  } catch (e) {
    next(e);
  }
};

