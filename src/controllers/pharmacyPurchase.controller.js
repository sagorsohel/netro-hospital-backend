import { db } from "../db/index.js";
import { pharmacySupplierPurchases as P, pharmacySuppliers as S } from "../db/schema.js";
import { and, eq, or, gte, lte, ilike, inArray, sql, desc } from "drizzle-orm";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { ApiError } from "../utils/ApiError.js";

const resolvePharmacyId = (req) =>
  Number(req.params?.pharmacyId || req.actor?.pharmacyId || Number(req.query?.pharmacyId) || 1001);

const ymd = (v, key) => {
  if (!v) return null;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw ApiError.badRequest(`"${key}" must be a date like 2026-12-02.`);
  return s;
};

/**
 * @desc Purchase history: every stock-in, grouped into one voucher per supplier per day
 *       (the same voucher the supplier page prints). Filters + totals for the whole period.
 * @route GET /api/v1/pharmacy-purchases?fromDate&toDate&supplierId&search&status=due|paid&page&limit
 */
export const getPurchaseVouchers = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 20);
    const fromDate = ymd(req.query.fromDate, "fromDate");
    const toDate = ymd(req.query.toDate, "toDate");
    const supplierId = typeof req.query.supplierId === "string" ? req.query.supplierId.trim() : "";
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = req.query.status === "due" || req.query.status === "paid" ? req.query.status : "";

    const conds = [eq(P.pharmacyId, pharmacyId)];
    if (fromDate) conds.push(gte(P.purchaseDate, fromDate));
    if (toDate) conds.push(lte(P.purchaseDate, toDate));
    if (supplierId) conds.push(eq(P.supplierId, supplierId));
    if (search) {
      const like = `%${search}%`;
      conds.push(
        or(
          ilike(P.medicineName, like),
          ilike(P.generic, like),
          ilike(P.voucherNo, like),
          ilike(P.batchNo, like),
          sql`EXISTS (SELECT 1 FROM pharmacy_suppliers s WHERE s.id = ${P.supplierId} AND s.company_name ILIKE ${like})`
        )
      );
    }
    const where = and(...conds);
    const having =
      status === "due" ? sql`SUM(${P.dueAmount}) > 0` : status === "paid" ? sql`SUM(${P.dueAmount}) <= 0` : undefined;

    // One row per (supplier, day)
    const grouped = db
      .select({
        supplierId: P.supplierId,
        purchaseDate: P.purchaseDate,
        voucherNo: sql`MIN(${P.voucherNo})`.as("voucher_no"),
        itemsCount: sql`COUNT(*)`.as("items_count"),
        totalBoxes: sql`COALESCE(SUM(${P.boxQty}), 0)`.as("total_boxes"),
        totalAmount: sql`COALESCE(SUM(${P.totalAmount}), 0)`.as("total_amount"),
        paidAmount: sql`COALESCE(SUM(${P.paidAmount}), 0)`.as("paid_amount"),
        dueAmount: sql`COALESCE(SUM(${P.dueAmount}), 0)`.as("due_amount"),
        lastAt: sql`MAX(${P.createdAt})`.as("last_at"),
      })
      .from(P)
      .where(where)
      .groupBy(P.supplierId, P.purchaseDate)
      .having(having)
      .as("g");

    const [[totals], groups] = await Promise.all([
      db
        .select({
          vouchers: sql`COUNT(*)`,
          items: sql`COALESCE(SUM(${grouped.itemsCount}), 0)`,
          boxes: sql`COALESCE(SUM(${grouped.totalBoxes}), 0)`,
          total: sql`COALESCE(SUM(${grouped.totalAmount}), 0)`,
          paid: sql`COALESCE(SUM(${grouped.paidAmount}), 0)`,
          due: sql`COALESCE(SUM(${grouped.dueAmount}), 0)`,
          dueVouchers: sql`COUNT(*) FILTER (WHERE ${grouped.dueAmount} > 0)`,
        })
        .from(grouped),
      db
        .select()
        .from(grouped)
        .orderBy(desc(grouped.purchaseDate), desc(grouped.lastAt))
        .limit(limit)
        .offset(offset),
    ]);

    // Items + supplier details for the vouchers on this page
    let items = [];
    let suppliers = [];
    if (groups.length) {
      const keyConds = groups.map((g) => and(eq(P.supplierId, g.supplierId), eq(P.purchaseDate, g.purchaseDate)));
      [items, suppliers] = await Promise.all([
        db
          .select()
          .from(P)
          .where(and(eq(P.pharmacyId, pharmacyId), or(...keyConds)))
          .orderBy(P.createdAt),
        db.select().from(S).where(inArray(S.id, [...new Set(groups.map((g) => g.supplierId))])),
      ]);
    }
    const supplierById = new Map(suppliers.map((s) => [s.id, s]));

    const data = groups.map((g) => {
      const supplier = supplierById.get(g.supplierId) || null;
      const total = Number(g.totalAmount);
      const paid = Number(g.paidAmount);
      const due = Number(g.dueAmount);
      const voucherItems = items.filter((i) => i.supplierId === g.supplierId && i.purchaseDate === g.purchaseDate);
      return {
        key: `${g.supplierId}_${g.purchaseDate}`,
        date: g.purchaseDate,
        voucherNo: g.voucherNo || `VOU-${String(g.purchaseDate).replace(/-/g, "")}`,
        supplierId: g.supplierId,
        supplier,
        itemsCount: Number(g.itemsCount),
        totalBoxes: Number(g.totalBoxes),
        totalAmount: total,
        paidAmount: paid,
        dueAmount: due,
        status: due <= 0 ? "PAID" : paid > 0 ? "PARTIAL" : "DUE",
        items: voucherItems,
        // staff who entered the purchases in this voucher
        buyers: [...new Set(voucherItems.map((i) => i.createdByName).filter(Boolean))],
      };
    });

    res.json({
      success: true,
      data,
      pagination: buildPaginationMeta(Number(totals?.vouchers || 0), page, limit),
      summary: {
        vouchers: Number(totals?.vouchers || 0),
        items: Number(totals?.items || 0),
        boxes: Number(totals?.boxes || 0),
        totalAmount: Number(totals?.total || 0),
        paidAmount: Number(totals?.paid || 0),
        dueAmount: Number(totals?.due || 0),
        dueVouchers: Number(totals?.dueVouchers || 0),
      },
    });
  } catch (error) {
    next(error);
  }
};
