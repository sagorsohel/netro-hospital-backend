import { db } from "../db/index.js";
import { pharmacyPackagingPresets } from "../db/schema.js";
import { eq, desc, and } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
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
    name: "Tablet Standard (10×10 = 100 Tabs)",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Tablet",
    quantityPerBox: 10,
    quantityPerStrip: 10,
    isDefault: true,
  },
  {
    name: "Tablet Extended (10×14 = 140 Tabs)",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Tablet",
    quantityPerBox: 10,
    quantityPerStrip: 14,
    isDefault: false,
  },
  {
    name: "Capsule Pack (10×10 = 100 Caps)",
    mainPackaging: "Box",
    subPackaging: "Strip",
    smallestUnit: "Capsule",
    quantityPerBox: 10,
    quantityPerStrip: 10,
    isDefault: false,
  },
  {
    name: "Syrup Bottle (1×100ml = 100 ml)",
    mainPackaging: "Box",
    subPackaging: "Bottle",
    smallestUnit: "ml",
    quantityPerBox: 1,
    quantityPerStrip: 100,
    isDefault: false,
  },
  {
    name: "Syrup Large (1×200ml = 200 ml)",
    mainPackaging: "Box",
    subPackaging: "Bottle",
    smallestUnit: "ml",
    quantityPerBox: 1,
    quantityPerStrip: 200,
    isDefault: false,
  },
  {
    name: "Eye / Ear Drops (1×5ml Vial)",
    mainPackaging: "Box",
    subPackaging: "Vial",
    smallestUnit: "Drops",
    quantityPerBox: 1,
    quantityPerStrip: 5,
    isDefault: false,
  },
  {
    name: "Ointment / Cream (1×15g Tube)",
    mainPackaging: "Box",
    subPackaging: "Tube",
    smallestUnit: "gm",
    quantityPerBox: 1,
    quantityPerStrip: 15,
    isDefault: false,
  },
  {
    name: "Injection Box (5 Vials / Ampoules)",
    mainPackaging: "Box",
    subPackaging: "Vial",
    smallestUnit: "Piece",
    quantityPerBox: 5,
    quantityPerStrip: 1,
    isDefault: false,
  },
  {
    name: "Sachet Powder (Pack of 20)",
    mainPackaging: "Box",
    subPackaging: "Sachet",
    smallestUnit: "Piece",
    quantityPerBox: 20,
    quantityPerStrip: 1,
    isDefault: false,
  },
];

/**
 * @desc Get all packaging presets for a pharmacy outlet
 * @route GET /api/v1/pharmacies/:pharmacyId/packaging-presets
 */
export const getPackagingPresets = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);

    let presets = await db
      .select()
      .from(pharmacyPackagingPresets)
      .where(eq(pharmacyPackagingPresets.pharmacyId, pharmacyId))
      .orderBy(desc(pharmacyPackagingPresets.isDefault), desc(pharmacyPackagingPresets.createdAt));

    // If pharmacy has no custom presets yet, initialize with default templates
    if (presets.length === 0) {
      const toInsert = DEFAULT_PRESETS.map((p) => ({
        id: generateId("pkg"),
        pharmacyId,
        ...p,
      }));

      await db.insert(pharmacyPackagingPresets).values(toInsert);

      presets = await db
        .select()
        .from(pharmacyPackagingPresets)
        .where(eq(pharmacyPackagingPresets.pharmacyId, pharmacyId))
        .orderBy(desc(pharmacyPackagingPresets.isDefault), desc(pharmacyPackagingPresets.createdAt));
    }

    res.json({
      success: true,
      data: presets,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Create a new packaging preset for a pharmacy outlet
 * @route POST /api/v1/pharmacies/:pharmacyId/packaging-presets
 */
export const createPackagingPreset = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const {
      name,
      mainPackaging = "Box",
      subPackaging = "Strip",
      smallestUnit = "Tablet",
      quantityPerBox = 10,
      quantityPerStrip = 10,
      isDefault = false,
    } = req.body;

    if (!name || !name.trim()) {
      throw ApiError.badRequest("Preset name is required.");
    }

    const qPerBox = Math.max(1, parseInt(quantityPerBox, 10) || 1);
    const qPerStrip = Math.max(1, parseInt(quantityPerStrip, 10) || 1);

    // If setting as default, remove default from others in this pharmacy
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
        mainPackaging: mainPackaging.trim(),
        subPackaging: subPackaging.trim(),
        smallestUnit: smallestUnit.trim(),
        quantityPerBox: qPerBox,
        quantityPerStrip: qPerStrip,
        isDefault: Boolean(isDefault),
      })
      .returning();

    res.status(201).json({
      success: true,
      message: `Packaging preset '${created.name}' created successfully.`,
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update an existing packaging preset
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
      throw ApiError.notFound("Packaging preset not found.");
    }

    const updates = { ...req.body, updatedAt: new Date() };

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
      message: `Packaging preset '${updated.name}' updated.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete a packaging preset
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
      throw ApiError.notFound("Packaging preset not found.");
    }

    res.json({
      success: true,
      message: "Packaging preset deleted successfully.",
    });
  } catch (error) {
    next(error);
  }
};
