import { db } from "../db/index.js";
import { pharmacyInvoices, medicines, pharmacyUsers, pharmacyCustomers } from "../db/schema.js";
import { getOptionalActor } from "../utils/actor.js";
import { loadCostResolver, piecesOf } from "../utils/cost.js";

export { piecesOf };
import { eq, ilike, or, and, desc, sql, inArray } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";
import { normalizePhone, samePhone } from "../utils/phone.js";

/**
 * @desc Get pharmacy POS invoices with search & pagination
 * @route GET /api/v1/pharmacy-invoices
 */
export const getPharmacyInvoices = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query, 12);
    const { search, status, sellerId } = req.query;

    const conditions = [];

    if (search) {
      const term = `%${search}%`;
      conditions.push(
        or(
          ilike(pharmacyInvoices.invoiceNo, term),
          ilike(pharmacyInvoices.customerName, term),
          ilike(pharmacyInvoices.phone, term),
          ilike(pharmacyInvoices.sellerName, term)
        )
      );
    }

    if (typeof sellerId === "string" && sellerId.trim()) {
      conditions.push(eq(pharmacyInvoices.sellerId, sellerId.trim()));
    }

    if (status === "Due") {
      // anything still owed (older sales may only have "Partial" as status)
      conditions.push(or(sql`${pharmacyInvoices.dueAmount} > 0`, eq(pharmacyInvoices.status, "Partial"), eq(pharmacyInvoices.status, "Due")));
    } else if (status === "Paid") {
      conditions.push(and(eq(pharmacyInvoices.status, "Paid"), or(sql`${pharmacyInvoices.dueAmount} IS NULL`, sql`${pharmacyInvoices.dueAmount} <= 0`)));
    } else if (status && status !== "all") {
      conditions.push(eq(pharmacyInvoices.status, status));
    }
    // where the sale came from: counter (POS) or the customer app
    // (app sales made before the "source" column existed are found by their payment text)
    const isAppSale = sql`(coalesce(${pharmacyInvoices.source}, 'pos') = 'app' OR coalesce(${pharmacyInvoices.paymentMethod}, '') ILIKE 'Online order%')`;
    if (req.query.source === "app") conditions.push(isAppSale);
    else if (req.query.source === "pos") conditions.push(sql`NOT (${isAppSale})`);
    if (typeof req.query.customerId === "string" && req.query.customerId.trim()) {
      conditions.push(eq(pharmacyInvoices.customerId, req.query.customerId.trim()));
    }

    const where = combineConditions(conditions);

    const [list, [{ total }]] = await Promise.all([
      db
        .select()
        .from(pharmacyInvoices)
        .where(where)
        .orderBy(desc(pharmacyInvoices.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(pharmacyInvoices).where(where),
    ]);

    res.json({
      success: true,
      data: list,
      pagination: buildPaginationMeta(total, page, limit),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Get single invoice by id
 * @route GET /api/v1/pharmacy-invoices/:id
 */
export const getPharmacyInvoiceById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [invoice] = await db
      .select()
      .from(pharmacyInvoices)
      .where(or(eq(pharmacyInvoices.id, id), eq(pharmacyInvoices.invoiceNo, id)));

    if (!invoice) throw ApiError.notFound("Invoice not found.");
    res.json({ success: true, data: invoice });
  } catch (error) {
    next(error);
  }
};

const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Each medicine can carry a "max discount %". Checks that no line, and not the
 * whole bill, gets more discount than its medicines allow.
 */
const checkDiscountLimits = async (items, discountAmount) => {
  const ids = [...new Set(items.map((i) => i.medicineId).filter(Boolean))];
  if (!ids.length) return;
  const rows = await db
    .select({ id: medicines.id, name: medicines.name, maxDiscountPercent: medicines.maxDiscountPercent })
    .from(medicines)
    .where(inArray(medicines.id, ids));
  const limits = new Map(rows.map((r) => [r.id, r]));

  let allowedTotal = 0;
  let gross = 0;
  for (const item of items) {
    const lineGross = money(item.quantity) * money(item.unitPrice);
    gross += lineGross;
    const med = limits.get(item.medicineId);
    const max = med?.maxDiscountPercent === null || med?.maxDiscountPercent === undefined ? null : money(med.maxDiscountPercent);
    if (max === null) {
      allowedTotal += lineGross;
      continue;
    }
    const lineCap = (lineGross * max) / 100;
    allowedTotal += lineCap;
    const lineDiscount = lineGross - money(item.totalPrice);
    if (item.totalPrice !== undefined && lineDiscount > lineCap + 0.01) {
      throw ApiError.badRequest(`${med.name}: maximum discount is ${max}% (৳${lineCap.toFixed(2)}).`);
    }
  }
  if (money(discountAmount) > Math.min(gross, allowedTotal) + 0.01) {
    throw ApiError.badRequest(`Total discount is too high. Maximum allowed for these medicines is ৳${allowedTotal.toFixed(2)}.`);
  }
};

/** Saves the real buying cost on every line, so profit stays right even if prices change later */
const attachItemCosts = async (items) => {
  const ids = [...new Set(items.map((i) => i.medicineId).filter(Boolean))];
  if (!ids.length) return items;
  const resolver = await loadCostResolver(ids);
  return items.map((item) => {
    if (!resolver.med(item.medicineId)) return item;
    const unitCost = resolver.costOf(item.medicineId);
    return { ...item, costPerPiece: Number(unitCost.toFixed(4)), costAmount: Number((unitCost * piecesOf(item)).toFixed(2)) };
  });
};

/**
 * @desc Create pharmacy POS invoice and auto-decrement stock
 * @route POST /api/v1/pharmacy-invoices
 */
export const createPharmacyInvoice = async (req, res, next) => {
  try {
    const {
      customerName,
      phone,
      memberId,
      isMember = false,
      hasPrescription = false,
      subtotal,
      discountAmount = "0",
      discountPercentage = "0",
      grandTotal,
      whatsappSent = false,
      smsSent = false,
      items = [],
      sellerId,
      customerId,
      paidAmount,
      paymentMethod,
      discountNote,
      cashReceived,
    } = req.body;

    // set only by the server itself when an app order is delivered (never from the request body)
    const internal = req.internalSale || null;

    await checkDiscountLimits(items, discountAmount);
    const itemsWithCost = await attachItemCosts(items);

    // who sold it: the staff member chosen at the POS (must be an active user),
    // otherwise whoever is logged in
    const actor = await getOptionalActor(req);
    let seller = null;
    if (sellerId) {
      const [u] = await db
        .select({ id: pharmacyUsers.id, name: pharmacyUsers.name, role: pharmacyUsers.role, pharmacyId: pharmacyUsers.pharmacyId, isActive: pharmacyUsers.isActive })
        .from(pharmacyUsers)
        .where(eq(pharmacyUsers.id, String(sellerId)));
      if (!u || !u.isActive) throw ApiError.badRequest("The selected seller is not an active staff member.");
      if (actor?.pharmacyId && u.pharmacyId !== actor.pharmacyId) throw ApiError.badRequest("The selected seller belongs to another pharmacy.");
      seller = u;
    } else if (actor) {
      seller = actor;
    }

    // ---- customer & money (paid now / still owed)
    const pharmacyId = Number(actor?.pharmacyId || req.body.pharmacyId || 1001);
    const total = Math.max(0, money(grandTotal));
    const hasPaid = paidAmount !== undefined && paidAmount !== null && paidAmount !== "";
    const paid = Math.min(total, Math.max(0, hasPaid ? money(paidAmount) : total));
    const due = Math.round((total - paid) * 100) / 100;

    let customer = null;
    if (customerId) {
      [customer] = await db
        .select()
        .from(pharmacyCustomers)
        .where(and(eq(pharmacyCustomers.id, String(customerId)), eq(pharmacyCustomers.pharmacyId, pharmacyId)));
      if (!customer) throw ApiError.badRequest("The selected patient was not found in this pharmacy.");
    }
    if (!customer && memberId) {
      [customer] = await db
        .select()
        .from(pharmacyCustomers)
        .where(and(eq(pharmacyCustomers.customerCode, String(memberId)), eq(pharmacyCustomers.pharmacyId, pharmacyId)));
    }
    const cleanPhone = normalizePhone(phone);
    if (!customer && cleanPhone && cleanPhone !== "01700000000") {
      [customer] = await db
        .select()
        .from(pharmacyCustomers)
        .where(and(samePhone(pharmacyCustomers.phone, cleanPhone), eq(pharmacyCustomers.pharmacyId, pharmacyId)))
        .limit(1);
    }
    if (due > 0 && !customer) {
      throw ApiError.badRequest("To keep a due (বাকি), choose the patient or add their name and phone first.");
    }
    const status = due <= 0 ? "Paid" : paid > 0 ? "Partial" : "Due";

    // cash the patient handed over and the change given back (optional)
    const hasCash = cashReceived !== undefined && cashReceived !== null && cashReceived !== "";
    const cashGiven = hasCash ? Math.max(0, money(cashReceived)) : null;
    if (cashGiven !== null && cashGiven + 0.009 < paid) {
      throw ApiError.badRequest(`Cash received (৳${cashGiven.toFixed(2)}) is less than the amount paid (৳${paid.toFixed(2)}).`);
    }
    const changeBack = cashGiven === null ? null : Math.round((cashGiven - paid) * 100) / 100;
    const note = String(discountNote || "").trim().slice(0, 300) || null;

    const invoiceNo = `PHARM-${Date.now().toString().slice(-6)}`;

    // Transaction to insert invoice and adjust medicine stocks
    const result = await db.transaction(async (tx) => {
      const [invoice] = await tx
        .insert(pharmacyInvoices)
        .values({
          id: generateId("inv"),
          invoiceNo,
          customerName: customer?.name || customerName || "Walk-in Patient",
          phone: customer?.phone || cleanPhone || "01700000000",
          memberId: memberId || null,
          isMember: Boolean(isMember),
          hasPrescription: Boolean(hasPrescription),
          subtotal: String(subtotal),
          discountAmount: String(discountAmount),
          discountPercentage: String(discountPercentage),
          grandTotal: String(grandTotal),
          status,
          pharmacyId,
          customerId: customer?.id || null,
          paidAmount: paid.toFixed(2),
          dueAmount: due.toFixed(2),
          paymentMethod: paymentMethod ? String(paymentMethod).slice(0, 50) : null,
          discountNote: money(discountAmount) > 0 ? note : null,
          cashReceived: cashGiven === null ? null : cashGiven.toFixed(2),
          changeAmount: changeBack === null ? null : changeBack.toFixed(2),
          source: internal?.source || "pos",
          deliveryCharge: money(internal?.deliveryCharge).toFixed(2),
          onlineOrderId: internal?.onlineOrderId || null,
          whatsappSent: Boolean(whatsappSent),
          smsSent: Boolean(smsSent),
          items: itemsWithCost,
          sellerId: seller?.id ? String(seller.id) : null,
          sellerName: seller?.name || null,
          sellerRole: seller?.role || null,
          createdById: actor?.id ? String(actor.id) : null,
          createdByName: actor?.name || null,
        })
        .returning();

      // Decrement stock for sold medicines
      // (an app order's medicines were already taken out of stock when it was confirmed)
      for (const item of internal?.stockAlreadyTaken ? [] : items) {
        if (item.medicineId && item.quantity) {
          // strips are sold as N strips but stock is kept in pieces
          const qtyInPieces = Number(item.piecesDeducted) || Number(item.quantity);
          await tx
            .update(medicines)
            .set({
              totalPieces: sql`GREATEST(0, ${medicines.totalPieces} - ${qtyInPieces})`,
            })
            .where(eq(medicines.id, item.medicineId));
        }
      }

      if (customer) {
        await tx
          .update(pharmacyCustomers)
          .set({
            totalOrders: sql`COALESCE(${pharmacyCustomers.totalOrders}, 0) + 1`,
            totalSpent: sql`COALESCE(${pharmacyCustomers.totalSpent}, 0) + ${total}`,
            updatedAt: new Date(),
          })
          .where(eq(pharmacyCustomers.id, customer.id));
      }

      return invoice;
    });

    res.status(201).json({
      success: true,
      message: `Invoice #${result.invoiceNo} created successfully.`,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

