import { db } from "../db/index.js";
import { pharmacyExpenses as E } from "../db/schema.js";
import { and, eq, gte, lte, ilike, or, desc, sql } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { ApiError } from "../utils/ApiError.js";

export const EXPENSE_CATEGORIES = [
  "Rent",
  "Salary",
  "Electricity",
  "Internet & Phone",
  "Transport",
  "Repair & Maintenance",
  "Cleaning",
  "Marketing",
  "Tax & Licence",
  "Expired / Damaged Stock",
  "Other",
];

const resolvePharmacyId = (req) =>
  Number(req.params?.pharmacyId || req.actor?.pharmacyId || Number(req.query?.pharmacyId) || 1001);

const ymd = (v, key, { required = false } = {}) => {
  if (v === undefined || v === null || v === "") {
    if (required) throw ApiError.badRequest(`"${key}" is required (YYYY-MM-DD).`);
    return null;
  }
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) {
    throw ApiError.badRequest(`"${key}" must be a date like 2026-12-03.`);
  }
  return s;
};

const isHttpUrl = (v) => /^https?:\/\/\S+$/i.test(String(v || ""));
const parseDocuments = (v) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return [];
  if (!Array.isArray(v)) throw ApiError.badRequest("Documents must be a list.");
  if (v.length > 10) throw ApiError.badRequest("You can attach at most 10 documents.");
  return v.map((d) => {
    if (!d || !isHttpUrl(d.url)) throw ApiError.badRequest("A document link is not valid.");
    return {
      url: String(d.url).trim().slice(0, 500),
      name: String(d.name || "Document").trim().slice(0, 200),
      size: Number.isFinite(Number(d.size)) ? Number(d.size) : null,
      mimetype: d.mimetype ? String(d.mimetype).slice(0, 100) : null,
    };
  });
};

/** Validates create (full) or update (partial) input */
const readBody = (body, { partial }) => {
  const out = {};
  if (!partial || body.expenseDate !== undefined) out.expenseDate = ymd(body.expenseDate, "expenseDate", { required: true });
  if (!partial || body.category !== undefined) {
    const c = String(body.category || "").trim();
    if (!c) throw ApiError.badRequest("Choose a category.");
    out.category = c.slice(0, 80);
  }
  if (!partial || body.title !== undefined) {
    const t = String(body.title || "").trim();
    if (!t) throw ApiError.badRequest("Write what the expense was for.");
    out.title = t.slice(0, 200);
  }
  if (!partial || body.amount !== undefined) {
    const a = Number(body.amount);
    if (!Number.isFinite(a) || a <= 0) throw ApiError.badRequest("Amount must be more than 0.");
    if (a > 99999999) throw ApiError.badRequest("Amount is too large.");
    out.amount = a.toFixed(2);
  }
  if (body.paymentMethod !== undefined) out.paymentMethod = String(body.paymentMethod || "Cash").slice(0, 50);
  if (body.note !== undefined) out.note = String(body.note || "").trim().slice(0, 1000) || null;
  const docs = parseDocuments(body.documents);
  if (docs !== undefined) out.documents = docs;
  return out;
};

/**
 * @route GET /api/pharmacy-expenses?fromDate&toDate&category&search&page&limit
 * Returns the list plus totals (and per-category totals) for the whole filter.
 */
export const listExpenses = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 20);
    const fromDate = ymd(req.query.fromDate, "fromDate");
    const toDate = ymd(req.query.toDate, "toDate");
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

    const conds = [eq(E.pharmacyId, pharmacyId)];
    if (fromDate) conds.push(gte(E.expenseDate, fromDate));
    if (toDate) conds.push(lte(E.expenseDate, toDate));
    if (category) conds.push(eq(E.category, category));
    if (search) {
      const like = `%${search}%`;
      conds.push(or(ilike(E.title, like), ilike(E.note, like), ilike(E.category, like)));
    }
    const where = and(...conds);

    const [rows, [totals], byCategory] = await Promise.all([
      db.select().from(E).where(where).orderBy(desc(E.expenseDate), desc(E.createdAt)).limit(limit).offset(offset),
      db
        .select({ count: sql`count(*)`.mapWith(Number), total: sql`coalesce(sum(${E.amount}), 0)`.mapWith(Number) })
        .from(E)
        .where(where),
      db
        .select({ category: E.category, count: sql`count(*)`.mapWith(Number), total: sql`coalesce(sum(${E.amount}), 0)`.mapWith(Number) })
        .from(E)
        .where(where)
        .groupBy(E.category)
        .orderBy(desc(sql`sum(${E.amount})`)),
    ]);

    res.json({
      success: true,
      data: rows,
      pagination: buildPaginationMeta(totals.count, page, limit),
      summary: { count: totals.count, total: Math.round(totals.total * 100) / 100, byCategory },
      categories: EXPENSE_CATEGORIES,
    });
  } catch (error) {
    next(error);
  }
};

/** @route POST /api/pharmacy-expenses */
export const createExpense = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const values = readBody(req.body || {}, { partial: false });
    const [created] = await db
      .insert(E)
      .values({
        id: generateId("exp"),
        pharmacyId,
        paymentMethod: "Cash",
        documents: [],
        ...values,
        createdBy: req.actor?.name ? String(req.actor.name).slice(0, 150) : null,
      })
      .returning();
    res.status(201).json({ success: true, message: "Expense added.", data: created });
  } catch (error) {
    next(error);
  }
};

/** @route PUT /api/pharmacy-expenses/:id */
export const updateExpense = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const values = readBody(req.body || {}, { partial: true });
    const [updated] = await db
      .update(E)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(E.id, req.params.id), eq(E.pharmacyId, pharmacyId)))
      .returning();
    if (!updated) throw ApiError.notFound("Expense not found.");
    res.json({ success: true, message: "Expense updated.", data: updated });
  } catch (error) {
    next(error);
  }
};

/** @route DELETE /api/pharmacy-expenses/:id */
export const deleteExpense = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const [deleted] = await db
      .delete(E)
      .where(and(eq(E.id, req.params.id), eq(E.pharmacyId, pharmacyId)))
      .returning({ id: E.id });
    if (!deleted) throw ApiError.notFound("Expense not found.");
    res.json({ success: true, message: "Expense deleted." });
  } catch (error) {
    next(error);
  }
};
