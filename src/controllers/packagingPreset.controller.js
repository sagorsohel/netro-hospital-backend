import { db } from "../db/index.js";
import { pharmacyPackagingPresets } from "../db/schema.js";
import { eq, desc, ilike, or, sql } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * Resolve target pharmacy ID from params, query, body, or auth token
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

const DEFAULT_PRESETS = [
  {
    name: "Tablet Standard (10×10×10 = 1,000 Tabs)",
    packingType: "Tablet",
    cartonUnit: "Carton",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Tablet",
    boxesPerCarton: 10,
    quantityPerBox: 10,
    quantityPerStrip: 10,
    isDefault: true,
  },
  {
    name: "Tablet Extended (5×10×14 = 700 Tabs)",
    packingType: "Tablet",
    cartonUnit: "Carton",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Tablet",
    boxesPerCarton: 5,
    quantityPerBox: 10,
    quantityPerStrip: 14,
    isDefault: false,
  },
  {
    name: "Capsule Pack (10×10×10 = 1,000 Caps)",
    packingType: "Capsule",
    cartonUnit: "Carton",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Capsule",
    boxesPerCarton: 10,
    quantityPerBox: 10,
    quantityPerStrip: 10,
    isDefault: false,
  },
  {
    name: "Syrup Bottle Carton (24 Bottles)",
    packingType: "Syrup",
    cartonUnit: "Carton",
    mainPackaging: "Pack",
    subPackaging: "Bottle",
    smallestUnit: "Bottle",
    boxesPerCarton: 24,
    quantityPerBox: 1,
    quantityPerStrip: 1,
    isDefault: false,
  },
  {
    name: "Eye / Ear Drops Carton (12×10 = 120 Vials)",
    packingType: "Eye Drops",
    cartonUnit: "Carton",
    mainPackaging: "Box",
    subPackaging: "Vial",
    smallestUnit: "Drops",
    boxesPerCarton: 12,
    quantityPerBox: 10,
    quantityPerStrip: 1,
    isDefault: false,
  },
  {
    name: "Ointment / Cream Carton (12×10 = 120 Tubes)",
    packingType: "Ointment",
    cartonUnit: "Carton",
    mainPackaging: "Box",
    subPackaging: "Tube",
    smallestUnit: "Tube",
    boxesPerCarton: 12,
    quantityPerBox: 10,
    quantityPerStrip: 1,
    isDefault: false,
  },
];

/**
 * @desc Get packaging presets / packing systems for a pharmacy outlet (paginated)
 * @route GET /api/v1/pharmacy-packaging-presets
 */
export const getPackagingPresets = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 50);
    const { search, type } = req.query;

    // Seed defaults once if pharmacy has 0 presets total
    const [{ existingCount }] = await db
      .select({ existingCount: sql`count(*)`.mapWith(Number) })
      .from(pharmacyPackagingPresets)
      .where(eq(pharmacyPackagingPresets.pharmacyId, pharmacyId));

    if (existingCount === 0 && !search && !type) {
      const toInsert = DEFAULT_PRESETS.map((p) => ({
        id: generateId("pkg"),
        pharmacyId,
        ...p,
      }));
      await db.insert(pharmacyPackagingPresets).values(toInsert);
    }

    const conditions = [eq(pharmacyPackagingPresets.pharmacyId, pharmacyId)];

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      conditions.push(
        or(
          ilike(pharmacyPackagingPresets.name, term),
          ilike(pharmacyPackagingPresets.packingType, term),
          ilike(pharmacyPackagingPresets.smallestUnit, term),
          ilike(pharmacyPackagingPresets.subPackaging, term),
          ilike(pharmacyPackagingPresets.mainPackaging, term)
        )
      );
    }

    if (type && type !== "all") {
      conditions.push(ilike(pharmacyPackagingPresets.packingType, `%${type.trim()}%`));
    }

    const where = combineConditions(conditions);

    const [presets, [{ total }]] = await Promise.all([
      db
        .select()
        .from(pharmacyPackagingPresets)
        .where(where)
        .orderBy(desc(pharmacyPackagingPresets.isDefault), desc(pharmacyPackagingPresets.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(pharmacyPackagingPresets).where(where),
    ]);

    res.json({
      success: true,
      data: presets,
      pagination: buildPaginationMeta(total, page, limit),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Create a new packing system preset for a pharmacy outlet
 * @route POST /api/v1/pharmacy-packaging-presets
 */
export const createPackagingPreset = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const {
      name,
      packingType = "Tablet",
      cartonUnit = "Carton",
      mainPackaging = "Box",
      subPackaging = "Strip",
      smallestUnit = "Tablet",
      boxesPerCarton = 1,
      quantityPerBox = 10,
      quantityPerStrip = 10,
      isDefault = false,
    } = req.body;

    if (!name || !name.trim()) {
      throw ApiError.badRequest("Packing System Name is required.");
    }

    const bPerCarton = Math.max(1, parseInt(boxesPerCarton, 10) || 1);
    const qPerBox = Math.max(1, parseInt(quantityPerBox, 10) || 1);
    const qPerStrip = Math.max(1, parseInt(quantityPerStrip, 10) || 1);

    if (isDefault) {
      await db
        .update(pharmacyPackagingPresets)
        .set({ isDefault: false })
        .where(eq(pharmacyPackagingPresets.pharmacyId, pharmacyId));
    }

    const [created] = await db
      .insert(pharmacyPackagingPresets)
      .values({
        id: generateId("pkg"),
        pharmacyId,
        name: name.trim(),
        packingType: (packingType || "Tablet").trim(),
        cartonUnit: (cartonUnit || "Carton").trim(),
        mainPackaging: (mainPackaging || "Box").trim(),
        subPackaging: (subPackaging || "Strip").trim(),
        smallestUnit: (smallestUnit || "Tablet").trim(),
        boxesPerCarton: bPerCarton,
        quantityPerBox: qPerBox,
        quantityPerStrip: qPerStrip,
        isDefault: Boolean(isDefault),
      })
      .returning();

    res.status(201).json({
      success: true,
      message: `Packing System '${created.name}' created successfully.`,
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update an existing packing system preset
 * @route PUT /api/v1/pharmacy-packaging-presets/:id
 */
export const updatePackagingPreset = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [existing] = await db
      .select()
      .from(pharmacyPackagingPresets)
      .where(eq(pharmacyPackagingPresets.id, id));

    if (!existing) {
      throw ApiError.notFound("Packing System preset not found.");
    }

    const updates = { ...req.body, updatedAt: new Date() };

    if (updates.boxesPerCarton !== undefined) {
      updates.boxesPerCarton = Math.max(1, parseInt(updates.boxesPerCarton, 10) || 1);
    }
    if (updates.quantityPerBox !== undefined) {
      updates.quantityPerBox = Math.max(1, parseInt(updates.quantityPerBox, 10) || 1);
    }
    if (updates.quantityPerStrip !== undefined) {
      updates.quantityPerStrip = Math.max(1, parseInt(updates.quantityPerStrip, 10) || 1);
    }

    if (updates.isDefault) {
      await db
        .update(pharmacyPackagingPresets)
        .set({ isDefault: false })
        .where(eq(pharmacyPackagingPresets.pharmacyId, existing.pharmacyId));
    }

    const [updated] = await db
      .update(pharmacyPackagingPresets)
      .set(updates)
      .where(eq(pharmacyPackagingPresets.id, id))
      .returning();

    res.json({
      success: true,
      message: `Packing System '${updated.name}' updated.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete a packing system preset
 * @route DELETE /api/v1/pharmacy-packaging-presets/:id
 */
export const deletePackagingPreset = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [deleted] = await db
      .delete(pharmacyPackagingPresets)
      .where(eq(pharmacyPackagingPresets.id, id))
      .returning();

    if (!deleted) {
      throw ApiError.notFound("Packing System preset not found.");
    }

    res.json({
      success: true,
      message: "Packing System preset deleted successfully.",
    });
  } catch (error) {
    next(error);
  }
};
