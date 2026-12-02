import jwt from "jsonwebtoken";
import { db } from "../db/index.js";
import { medicines } from "../db/schema.js";
import { eq, ilike, or, desc, sql, lte } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";
import { JWT_SECRET } from "../middleware/pharmacyAuth.js";
import {
  resolveSupplierForMedicine,
  recordSupplierPurchaseEntry,
} from "../utils/supplierLedger.js";

const extractOptionalPharmacyId = (req) => {
  if (req.actor?.pharmacyId) return Number(req.actor.pharmacyId);
  if (req.body?.pharmacyId) return Number(req.body.pharmacyId);
  if (req.query?.pharmacyId) return Number(req.query.pharmacyId);
  try {
    const authHeader = req.headers?.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1];
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded?.pharmacyId) return Number(decoded.pharmacyId);
    }
  } catch {
    // ignore optional token errors
  }
  return 1001;
};

/**
 * @desc Get all medicines (search, category, lowStock filter, pagination)
 * @route GET /api/v1/medicines
 */
export const getMedicines = async (req, res, next) => {
  try {
    const { page, limit, offset } = getPagination(req.query, 12);
    const { search, category, lowStock } = req.query;

    const conditions = [];

    if (search) {
      const term = `%${search}%`;
      conditions.push(
        or(
          ilike(medicines.name, term),
          ilike(medicines.generic, term),
          ilike(medicines.category, term),
          ilike(medicines.batchNo, term),
          ilike(medicines.supplier, term)
        )
      );
    }

    if (category && category !== "all") {
      conditions.push(eq(medicines.category, category));
    }

    if (lowStock === "true" || lowStock === true) {
      conditions.push(lte(medicines.totalPieces, medicines.minThresholdPieces));
    }

    const where = combineConditions(conditions);

    const [list, [{ total }]] = await Promise.all([
      db
        .select()
        .from(medicines)
        .where(where)
        .orderBy(desc(medicines.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(medicines).where(where),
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
 * @desc Get single medicine by id
 * @route GET /api/v1/medicines/:id
 */
export const getMedicineById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [item] = await db.select().from(medicines).where(eq(medicines.id, id));
    if (!item) throw ApiError.notFound("Medicine not found.");
    res.json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Create / Stock-in a new medicine
 * @route POST /api/v1/medicines
 */
export const createMedicine = async (req, res, next) => {
  try {
    const {
      name,
      generic,
      category,
      cartonQty = 0,
      packetPerCarton,
      piecePerPacket,
      mainPackaging = "Box",
      subPackaging = "Strip",
      smallestUnit = "Tablet",
      quantityPerBox,
      quantityPerStrip,
      boxesPerCarton = 1,
      packingSystemId = null,
      packingType = null,
      rackLocation = null,
      unitSellingPrice,
      stripSellingPrice,
      batchNo,
      expiryDate,
      minThresholdPieces = 100,
      supplierId,
      supplier,
      purchasePricePerBox = 0,
      totalPurchaseAmount,
      paidAmount = 0,
      paymentMethod = "Cash",
      purchaseDate,
      purchaseNotes,
      branch = "Main Hospital Pharmacy",
    } = req.body;

    const pharmacyId = extractOptionalPharmacyId(req);

    // Resolve registered supplier depot if matched by id or company name
    const matchedSupplier = await resolveSupplierForMedicine({
      pharmacyId,
      supplierId,
      supplierName: supplier,
    });

    // Harmonize packaging fields
    const finalQuantityPerBox = Number(quantityPerBox || packetPerCarton || 10);
    const finalQuantityPerStrip = Number(quantityPerStrip || piecePerPacket || 10);
    const finalBoxQty = Number(req.body.boxQty !== undefined ? req.body.boxQty : cartonQty);

    const calculatedTotal = finalBoxQty > 0 
      ? finalBoxQty * finalQuantityPerBox * finalQuantityPerStrip 
      : finalQuantityPerBox * finalQuantityPerStrip;

    const totalPieces =
      req.body.totalPieces !== undefined
        ? Number(req.body.totalPieces)
        : calculatedTotal;

    const unitBoxCost = Math.max(0, parseFloat(String(purchasePricePerBox || 0)) || 0);

    const [created] = await db
      .insert(medicines)
      .values({
        id: generateId("med"),
        name,
        generic,
        category,
        cartonQty: finalBoxQty,
        packetPerCarton: finalQuantityPerBox,
        piecePerPacket: finalQuantityPerStrip,
        mainPackaging,
        subPackaging,
        smallestUnit,
        quantityPerBox: finalQuantityPerBox,
        quantityPerStrip: finalQuantityPerStrip,
        boxesPerCarton: Math.max(1, Number(boxesPerCarton) || 1),
        packingSystemId: packingSystemId || null,
        packingType: packingType || category || null,
        rackLocation: rackLocation ? String(rackLocation).trim() : null,
        totalPieces,
        unitSellingPrice: String(unitSellingPrice),
        stripSellingPrice: String(stripSellingPrice || Number(unitSellingPrice) * finalQuantityPerStrip),
        batchNo: batchNo || `BATCH-${Date.now().toString().slice(-4)}`,
        expiryDate: expiryDate || "2027-12-31",
        minThresholdPieces: Number(minThresholdPieces),
        supplierId: matchedSupplier?.id || supplierId || null,
        supplier: matchedSupplier?.companyName || supplier || "Direct Supply",
        purchasePricePerBox: unitBoxCost.toFixed(2),
        branch,
      })
      .returning();

    // Automatically calculate & record Supplier Purchase Ledger entry for that date
    let supplierPurchase = null;
    if (matchedSupplier) {
      supplierPurchase = await recordSupplierPurchaseEntry({
        pharmacyId,
        supplierId: matchedSupplier.id,
        medicineId: created.id,
        medicineName: created.name,
        generic: created.generic,
        batchNo: created.batchNo,
        purchaseDate,
        boxQty: finalBoxQty,
        quantityPerBox: finalQuantityPerBox,
        quantityPerStrip: finalQuantityPerStrip,
        boxesPerCarton: Math.max(1, Number(boxesPerCarton) || 1),
        packingSystemId: packingSystemId || null,
        packingType: packingType || category || null,
        rackLocation: rackLocation ? String(rackLocation).trim() : null,
        totalPieces,
        mainPackaging,
        subPackaging,
        smallestUnit,
        purchasePricePerBox: unitBoxCost,
        totalAmount: totalPurchaseAmount,
        paidAmount,
        paymentMethod,
        notes: purchaseNotes,
      });
    }

    res.status(201).json({
      success: true,
      message: `${created.name} added to inventory.`,
      data: created,
      supplierPurchase,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update a medicine
 * @route PUT /api/v1/medicines/:id
 */
export const updateMedicine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [existing] = await db.select().from(medicines).where(eq(medicines.id, id));
    if (!existing) throw ApiError.notFound("Medicine not found.");

    const {
      boxQty,
      pharmacyId: bodyPharmacyId,
      totalPurchaseAmount,
      paidAmount,
      paymentMethod,
      purchaseDate,
      purchaseNotes,
      recordPurchase,
      restockBoxes,
      ...updates
    } = req.body;

    // Harmonize packaging updates if provided
    if (updates.quantityPerBox !== undefined && updates.packetPerCarton === undefined) {
      updates.packetPerCarton = Number(updates.quantityPerBox);
    }
    if (updates.packetPerCarton !== undefined && updates.quantityPerBox === undefined) {
      updates.quantityPerBox = Number(updates.packetPerCarton);
    }
    if (updates.quantityPerStrip !== undefined && updates.piecePerPacket === undefined) {
      updates.piecePerPacket = Number(updates.quantityPerStrip);
    }
    if (updates.piecePerPacket !== undefined && updates.quantityPerStrip === undefined) {
      updates.quantityPerStrip = Number(updates.piecePerPacket);
    }
    if (boxQty !== undefined && updates.cartonQty === undefined) {
      updates.cartonQty = Number(boxQty);
    }

    if (updates.cartonQty !== undefined || updates.packetPerCarton !== undefined || updates.piecePerPacket !== undefined) {
      const cQty = updates.cartonQty !== undefined ? Number(updates.cartonQty) : existing.cartonQty;
      const pPerC = updates.packetPerCarton !== undefined ? Number(updates.packetPerCarton) : existing.packetPerCarton;
      const pcPerP = updates.piecePerPacket !== undefined ? Number(updates.piecePerPacket) : existing.piecePerPacket;
      if (updates.totalPieces === undefined) {
        updates.totalPieces = cQty > 0 ? cQty * pPerC * pcPerP : pPerC * pcPerP;
      }
    }

    const pharmacyId = extractOptionalPharmacyId(req);
    if (updates.supplier !== undefined || updates.supplierId !== undefined) {
      const matched = await resolveSupplierForMedicine({
        pharmacyId,
        supplierId: updates.supplierId,
        supplierName: updates.supplier,
      });
      if (matched) {
        updates.supplierId = matched.id;
        updates.supplier = matched.companyName;
      }
    }
    if (updates.purchasePricePerBox !== undefined) {
      updates.purchasePricePerBox = String(Math.max(0, parseFloat(String(updates.purchasePricePerBox || 0)) || 0).toFixed(2));
    }

    const [updated] = await db
      .update(medicines)
      .set(updates)
      .where(eq(medicines.id, id))
      .returning();

    if (recordPurchase) {
      const matched = await resolveSupplierForMedicine({
        pharmacyId,
        supplierId: updated.supplierId,
        supplierName: updated.supplier,
      });
      if (matched) {
        const addedBoxes = Number(restockBoxes !== undefined ? restockBoxes : updated.cartonQty || 0);
        const qBox = Number(updated.quantityPerBox || updated.packetPerCarton || 10);
        const qStrip = Number(updated.quantityPerStrip || updated.piecePerPacket || 10);
        await recordSupplierPurchaseEntry({
          pharmacyId,
          supplierId: matched.id,
          medicineId: updated.id,
          medicineName: updated.name,
          generic: updated.generic,
          batchNo: updated.batchNo,
          purchaseDate,
          boxQty: addedBoxes,
          quantityPerBox: qBox,
          quantityPerStrip: qStrip,
          totalPieces: addedBoxes * qBox * qStrip,
          mainPackaging: updated.mainPackaging,
          subPackaging: updated.subPackaging,
          smallestUnit: updated.smallestUnit,
          purchasePricePerBox: updated.purchasePricePerBox,
          totalAmount: totalPurchaseAmount,
          paidAmount: paidAmount || 0,
          paymentMethod: paymentMethod || "Cash",
          notes: purchaseNotes,
        });
      }
    }

    res.json({ success: true, message: "Medicine updated.", data: updated });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete a medicine
 * @route DELETE /api/v1/medicines/:id
 */
export const deleteMedicine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [deleted] = await db.delete(medicines).where(eq(medicines.id, id)).returning({ id: medicines.id });
    if (!deleted) throw ApiError.notFound("Medicine not found.");
    res.json({ success: true, message: "Medicine removed from stock." });
  } catch (error) {
    next(error);
  }
};

