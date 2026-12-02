import { db } from "../db/index.js";
import {
  pharmacySuppliers,
  pharmacySupplierPurchases,
  pharmacySupplierPayments,
} from "../db/schema.js";
import { eq, and, ilike, or, desc, sql } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";
import { actorStamp } from "../utils/actor.js";
import {
  allocateSupplierPayment,
  buildSupplierHistoryData,
  recordSupplierPurchaseEntry,
} from "../utils/supplierLedger.js";

/**
 * Helper to determine the strictly scoped pharmacy ID
 */
const resolvePharmacyId = (req) => {
  const pId =
    req.params?.pharmacyId ||
    req.actor?.pharmacyId ||
    Number(req.query?.pharmacyId) ||
    Number(req.body?.pharmacyId) ||
    1001;
  return Number(pId);
};

/**
 * @desc Get supplier depots scoped strictly to this pharmacy
 * @route GET /api/v1/pharmacy-suppliers
 */
export const getPharmacySuppliers = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 50);
    const { search, isActive } = req.query;

    const conditions = [eq(pharmacySuppliers.pharmacyId, pharmacyId)];

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      conditions.push(
        or(
          ilike(pharmacySuppliers.companyName, term),
          ilike(pharmacySuppliers.contactPerson, term),
          ilike(pharmacySuppliers.phone, term),
          ilike(pharmacySuppliers.address, term)
        )
      );
    }

    if (isActive !== undefined) {
      conditions.push(eq(pharmacySuppliers.isActive, isActive === "true" || isActive === true));
    }

    const where = combineConditions(conditions);

    const [list, [{ total }], purchaseTotals, paymentTotals] = await Promise.all([
      db
        .select()
        .from(pharmacySuppliers)
        .where(where)
        .orderBy(desc(pharmacySuppliers.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(pharmacySuppliers).where(where),
      db
        .select({
          supplierId: pharmacySupplierPurchases.supplierId,
          totalBilled: sql`COALESCE(SUM(${pharmacySupplierPurchases.totalAmount}), 0)`,
          purchaseCount: sql`COUNT(*)`.mapWith(Number),
        })
        .from(pharmacySupplierPurchases)
        .where(eq(pharmacySupplierPurchases.pharmacyId, pharmacyId))
        .groupBy(pharmacySupplierPurchases.supplierId),
      db
        .select({
          supplierId: pharmacySupplierPayments.supplierId,
          totalPaid: sql`COALESCE(SUM(${pharmacySupplierPayments.amount}), 0)`,
        })
        .from(pharmacySupplierPayments)
        .where(eq(pharmacySupplierPayments.pharmacyId, pharmacyId))
        .groupBy(pharmacySupplierPayments.supplierId),
    ]);

    const purchaseMap = new Map(purchaseTotals.map((p) => [p.supplierId, p]));
    const paymentMap = new Map(paymentTotals.map((p) => [p.supplierId, p]));

    const enrichedList = list.map((sup) => {
      const pStats = purchaseMap.get(sup.id);
      const payStats = paymentMap.get(sup.id);
      const totalBilled = Number(parseFloat(String(pStats?.totalBilled || 0)).toFixed(2));
      const totalPaid = Number(parseFloat(String(payStats?.totalPaid || 0)).toFixed(2));
      const totalDue = Math.max(0, Number((totalBilled - totalPaid).toFixed(2)));
      return {
        ...sup,
        totalBilled,
        totalPaid,
        totalDue,
        purchaseCount: Number(pStats?.purchaseCount || 0),
      };
    });

    res.json({
      success: true,
      data: enrichedList,
      pagination: buildPaginationMeta(total, page, limit),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Get single supplier depot by id
 * @route GET /api/v1/pharmacy-suppliers/:id
 */
export const getPharmacySupplierById = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [supplier] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)));

    if (!supplier) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    res.json({
      success: true,
      data: supplier,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Register a new supplier depot scoped to this pharmacy
 * @route POST /api/v1/pharmacy-suppliers
 */
export const createPharmacySupplier = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { companyName, contactPerson, phone, address } = req.body;

    if (!companyName || !companyName.trim()) {
      throw ApiError.badRequest("Company / Manufacturer Name is required.");
    }
    if (!phone || !phone.trim()) {
      throw ApiError.badRequest("Phone Number is required.");
    }

    const id = generateId("sup");

    const [created] = await db
      .insert(pharmacySuppliers)
      .values({
        id,
        pharmacyId,
        companyName: companyName.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone.trim(),
        address: address?.trim() || null,
        isActive: true,
      })
      .returning();

    res.status(201).json({
      success: true,
      message: "Supplier depot registered successfully.",
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update supplier depot details
 * @route PUT /api/v1/pharmacy-suppliers/:id
 */
export const updatePharmacySupplier = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;
    const { companyName, contactPerson, phone, address, isActive } = req.body;

    const [existing] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)));

    if (!existing) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    const updateFields = {
      updatedAt: new Date(),
    };

    if (companyName !== undefined) {
      if (!companyName.trim()) throw ApiError.badRequest("Company / Manufacturer Name cannot be empty.");
      updateFields.companyName = companyName.trim();
    }
    if (contactPerson !== undefined) updateFields.contactPerson = contactPerson ? contactPerson.trim() : null;
    if (phone !== undefined) {
      if (!phone.trim()) throw ApiError.badRequest("Phone Number cannot be empty.");
      updateFields.phone = phone.trim();
    }
    if (address !== undefined) updateFields.address = address ? address.trim() : null;
    if (isActive !== undefined) updateFields.isActive = Boolean(isActive);

    const [updated] = await db
      .update(pharmacySuppliers)
      .set(updateFields)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)))
      .returning();

    res.json({
      success: true,
      message: "Supplier depot updated successfully.",
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete supplier depot
 * @route DELETE /api/v1/pharmacy-suppliers/:id
 */
export const deletePharmacySupplier = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [deleted] = await db
      .delete(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)))
      .returning();

    if (!deleted) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    res.json({
      success: true,
      message: "Supplier depot deleted successfully.",
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Get complete supplier details, date-wise purchase vouchers, due & payment history
 * @route GET /api/v1/pharmacy-suppliers/:id/history
 */
export const getPharmacySupplierHistory = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [supplier] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)));

    if (!supplier) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    const history = await buildSupplierHistoryData(pharmacyId, id);

    res.json({
      success: true,
      data: {
        supplier,
        ...history,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Record a payment (full/partial due settlement) for a supplier depot
 * @route POST /api/v1/pharmacy-suppliers/:id/payments
 */
export const recordPharmacySupplierPayment = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;
    const { amount, paymentDate, paymentMethod = "Cash", note, targetDate } = req.body;

    const [supplier] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)));

    if (!supplier) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    const numAmount = parseFloat(String(amount || 0));
    if (isNaN(numAmount) || numAmount <= 0) {
      throw ApiError.badRequest("Payment amount must be greater than zero.");
    }

    const payment = await allocateSupplierPayment({
      pharmacyId,
      supplierId: id,
      amount: numAmount,
      paymentDate,
      paymentMethod,
      note,
      targetDate,
    });

    const history = await buildSupplierHistoryData(pharmacyId, id);

    res.status(201).json({
      success: true,
      message: `Payment of ৳${numAmount.toFixed(2)} recorded for ${supplier.companyName}.`,
      data: {
        payment,
        summary: history.summary,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Record a standalone purchase/supply entry for a supplier depot
 * @route POST /api/v1/pharmacy-suppliers/:id/purchases
 */
export const createPharmacySupplierPurchase = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [supplier] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, id)));

    if (!supplier) {
      throw ApiError.notFound("Supplier depot not found in this pharmacy.");
    }

    const { medicineName } = req.body;
    if (!medicineName || !medicineName.trim()) {
      throw ApiError.badRequest("Medicine / Item name is required.");
    }

    const purchase = await recordSupplierPurchaseEntry({
      pharmacyId,
      supplierId: id,
      ...req.body,
      ...(await actorStamp(req)), // after the body so it can't be faked
    });

    res.status(201).json({
      success: true,
      message: "Supplier purchase entry recorded.",
      data: purchase,
    });
  } catch (error) {
    next(error);
  }
};
