import { db } from "../db/index.js";
import { pharmacySuppliers } from "../db/schema.js";
import { eq, and, ilike, or, desc, sql } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";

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

    const [list, [{ total }]] = await Promise.all([
      db
        .select()
        .from(pharmacySuppliers)
        .where(where)
        .orderBy(desc(pharmacySuppliers.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(pharmacySuppliers).where(where),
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
