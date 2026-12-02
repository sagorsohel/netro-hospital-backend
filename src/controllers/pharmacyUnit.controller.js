import { db } from "../db/index.js";
import { pharmacyUnits } from "../db/schema.js";
import { eq, and, ilike, or, desc, sql } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";

const resolvePharmacyId = (req) => {
  const pId =
    req.params?.pharmacyId ||
    req.actor?.pharmacyId ||
    Number(req.query?.pharmacyId) ||
    Number(req.body?.pharmacyId) ||
    1001;
  return Number(pId);
};

export const DEFAULT_PHARMACY_UNITS = [
  { nameEn: "Tablet", nameBn: "ট্যাবলেট", type: "Base Unit" },
  { nameEn: "Capsule", nameBn: "ক্যাপসুল", type: "Base Unit" },
  { nameEn: "Syrup", nameBn: "সিরাপ", type: "Liquid / Syrup" },
  { nameEn: "Bottle", nameBn: "বোতল", type: "Base Unit" },
  { nameEn: "ml", nameBn: "মিলি", type: "Liquid / Syrup" },
  { nameEn: "Drops", nameBn: "ড্রপস", type: "Liquid / Syrup" },
  { nameEn: "Vial", nameBn: "ভায়াল / ইনজেকশন", type: "Injection / Vial" },
  { nameEn: "Tube", nameBn: "টিউব", type: "Tube / Cream" },
  { nameEn: "Sachet", nameBn: "স্যাশে", type: "Base Unit" },
  { nameEn: "Strip", nameBn: "পাতা / স্ট্রিপ", type: "Strip / Pata" },
  { nameEn: "Box", nameBn: "বক্স", type: "Box" },
  { nameEn: "Carton", nameBn: "কার্টুন", type: "Carton" },
  { nameEn: "Piece", nameBn: "পিস", type: "Base Unit" },
];

/**
 * @desc Get paginated pharmacy units scoped to pharmacyId
 * @route GET /api/v1/pharmacy-units
 */
export const getPharmacyUnits = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 10);
    const { search, type, isActive } = req.query;

    const conditions = [eq(pharmacyUnits.pharmacyId, pharmacyId)];

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      conditions.push(
        or(
          ilike(pharmacyUnits.nameEn, term),
          ilike(pharmacyUnits.nameBn, term),
          ilike(pharmacyUnits.type, term)
        )
      );
    }

    if (type && type !== "all") {
      conditions.push(ilike(pharmacyUnits.type, `%${type.trim()}%`));
    }

    if (isActive !== undefined && isActive !== "all") {
      conditions.push(eq(pharmacyUnits.isActive, isActive === "true" || isActive === true));
    }

    const where = combineConditions(conditions);

    const [list, [{ total }]] = await Promise.all([
      db
        .select()
        .from(pharmacyUnits)
        .where(where)
        .orderBy(desc(pharmacyUnits.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(pharmacyUnits).where(where),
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
 * @desc Seed default units for a pharmacy (only adds missing English unit names)
 * @route POST /api/v1/pharmacy-units/seed-defaults
 */
export const seedDefaultPharmacyUnits = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);

    const existing = await db
      .select({ nameEn: pharmacyUnits.nameEn })
      .from(pharmacyUnits)
      .where(eq(pharmacyUnits.pharmacyId, pharmacyId));

    const existingNames = new Set(existing.map((e) => e.nameEn.toLowerCase()));
    const toInsert = DEFAULT_PHARMACY_UNITS.filter((u) => !existingNames.has(u.nameEn.toLowerCase())).map(
      (u) => ({
        id: generateId("unit"),
        pharmacyId,
        nameEn: u.nameEn,
        nameBn: u.nameBn,
        type: u.type,
        isActive: true,
      })
    );

    if (toInsert.length > 0) {
      await db.insert(pharmacyUnits).values(toInsert);
    }

    res.status(201).json({
      success: true,
      message:
        toInsert.length > 0
          ? `${toInsert.length} default units loaded successfully.`
          : "All default units already exist.",
      insertedCount: toInsert.length,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Create a new unit (nameEn, nameBn, type)
 * @route POST /api/v1/pharmacy-units
 */
export const createPharmacyUnit = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { nameEn, nameBn, type = "Base Unit", isActive = true } = req.body;

    if (!nameEn || !nameEn.trim()) {
      throw ApiError.badRequest("Unit Name (English) is required.");
    }
    if (!type || !type.trim()) {
      throw ApiError.badRequest("Unit Type is required.");
    }

    const [created] = await db
      .insert(pharmacyUnits)
      .values({
        id: generateId("unit"),
        pharmacyId,
        nameEn: nameEn.trim(),
        nameBn: nameBn?.trim() || null,
        type: type.trim(),
        isActive: Boolean(isActive),
      })
      .returning();

    res.status(201).json({
      success: true,
      message: `Unit '${created.nameEn}' created successfully.`,
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update an existing unit
 * @route PUT /api/v1/pharmacy-units/:id
 */
export const updatePharmacyUnit = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;
    const { nameEn, nameBn, type, isActive } = req.body;

    const [existing] = await db
      .select()
      .from(pharmacyUnits)
      .where(and(eq(pharmacyUnits.pharmacyId, pharmacyId), eq(pharmacyUnits.id, id)));

    if (!existing) {
      throw ApiError.notFound("Unit not found in this pharmacy.");
    }

    const updates = { updatedAt: new Date() };
    if (nameEn !== undefined) {
      if (!nameEn.trim()) throw ApiError.badRequest("Unit Name (English) cannot be empty.");
      updates.nameEn = nameEn.trim();
    }
    if (nameBn !== undefined) updates.nameBn = nameBn ? nameBn.trim() : null;
    if (type !== undefined) {
      if (!type.trim()) throw ApiError.badRequest("Unit Type cannot be empty.");
      updates.type = type.trim();
    }
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const [updated] = await db
      .update(pharmacyUnits)
      .set(updates)
      .where(and(eq(pharmacyUnits.pharmacyId, pharmacyId), eq(pharmacyUnits.id, id)))
      .returning();

    res.json({
      success: true,
      message: `Unit '${updated.nameEn}' updated.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete a unit
 * @route DELETE /api/v1/pharmacy-units/:id
 */
export const deletePharmacyUnit = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [deleted] = await db
      .delete(pharmacyUnits)
      .where(and(eq(pharmacyUnits.pharmacyId, pharmacyId), eq(pharmacyUnits.id, id)))
      .returning();

    if (!deleted) {
      throw ApiError.notFound("Unit not found in this pharmacy.");
    }

    res.json({
      success: true,
      message: `Unit '${deleted.nameEn}' deleted.`,
    });
  } catch (error) {
    next(error);
  }
};
