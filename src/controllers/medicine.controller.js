import jwt from "jsonwebtoken";
import { db } from "../db/index.js";
import { medicines, pharmacySupplierPurchases, pharmacySuppliers } from "../db/schema.js";
import { eq, ilike, or, desc, sql, lte, and } from "drizzle-orm";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { ApiError } from "../utils/ApiError.js";
import { JWT_SECRET } from "../middleware/pharmacyAuth.js";
import {
  resolveSupplierForMedicine,
  recordSupplierPurchaseEntry,
} from "../utils/supplierLedger.js";
import { nextAutoSku, resolveSku } from "../utils/sku.js";
import { actorStamp } from "../utils/actor.js";

const cleanText = (v, max) => {
  if (v === undefined) return undefined;
  const s = v === null ? "" : String(v).trim();
  return s ? s.slice(0, max) : null;
};

/** "" / null -> null (no limit); otherwise a number 0-100 */
const parseMaxDiscount = (v) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw ApiError.badRequest("Max discount must be between 0 and 100 %.");
  }
  return n.toFixed(2);
};

const isHttpUrl = (v) => /^https?:\/\/\S+$/i.test(String(v || ""));

/** product photo: "" / null -> null; must be an http(s) link */
const parseImageUrl = (v) => {
  if (v === undefined) return undefined;
  if (v === null || String(v).trim() === "") return null;
  const url = String(v).trim();
  if (!isHttpUrl(url) || url.length > 500) throw ApiError.badRequest("Product photo link is not valid.");
  return url;
};

/** documents: up to 10 uploaded files [{ url, name, size, mimetype }] */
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

const isUniqueViolation = (err) => (err?.code || err?.cause?.code) === "23505";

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
    const { search, category, lowStock, expiry, sort } = req.query;
    const todayYmd = new Date().toISOString().slice(0, 10);
    const soonYmd = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
    const expYmd = sql`substring(${medicines.expiryDate}, 1, 10)`;

    const conditions = [];

    if (search) {
      const term = `%${search}%`;
      conditions.push(
        or(
          ilike(medicines.name, term),
          ilike(medicines.generic, term),
          ilike(medicines.category, term),
          ilike(medicines.batchNo, term),
          ilike(medicines.supplier, term),
          eq(medicines.sku, String(search).trim())
        )
      );
    }

    if (category && category !== "all") {
      conditions.push(eq(medicines.category, category));
    }

    if (lowStock === "true" || lowStock === true) {
      conditions.push(lte(medicines.totalPieces, medicines.minThresholdPieces));
    }

    // counts for the expiry tabs ignore the expiry tab itself
    const baseWhere = combineConditions([...conditions]);

    // expiry tabs: expired (date passed), soon (within 90 days), ok
    if (expiry === "expired") conditions.push(sql`${expYmd} < ${todayYmd}`);
    else if (expiry === "soon") conditions.push(sql`${expYmd} >= ${todayYmd} AND ${expYmd} <= ${soonYmd}`);
    else if (expiry === "alert") conditions.push(sql`${expYmd} <= ${soonYmd}`);
    else if (expiry === "ok") conditions.push(sql`${expYmd} > ${soonYmd}`);

    const where = combineConditions(conditions);
    // expiry tabs and sort=expiry show the soonest expiry first
    const order = expiry === "expired" || expiry === "soon" || expiry === "alert" || sort === "expiry" ? [sql`${expYmd} ASC`] : [desc(medicines.createdAt)];

    const [list, [{ total }], [counts]] = await Promise.all([
      db
        .select()
        .from(medicines)
        .where(where)
        .orderBy(...order)
        .limit(limit)
        .offset(offset),
      db.select({ total: sql`count(*)`.mapWith(Number) }).from(medicines).where(where),
      db
        .select({
          all: sql`count(*)`.mapWith(Number),
          expired: sql`count(*) FILTER (WHERE ${expYmd} < ${todayYmd})`.mapWith(Number),
          soon: sql`count(*) FILTER (WHERE ${expYmd} >= ${todayYmd} AND ${expYmd} <= ${soonYmd})`.mapWith(Number),
        })
        .from(medicines)
        .where(baseWhere),
    ]);

    res.json({
      success: true,
      data: list,
      expiryCounts: { all: counts?.all || 0, expired: counts?.expired || 0, soon: counts?.soon || 0 },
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

    // Every stock-in of this medicine (newest first) with its supplier
    const purchases = await db
      .select({
        purchase: pharmacySupplierPurchases,
        supplierName: pharmacySuppliers.companyName,
        supplierPhone: pharmacySuppliers.phone,
      })
      .from(pharmacySupplierPurchases)
      .leftJoin(pharmacySuppliers, eq(pharmacySuppliers.id, pharmacySupplierPurchases.supplierId))
      .where(eq(pharmacySupplierPurchases.medicineId, id))
      .orderBy(desc(pharmacySupplierPurchases.purchaseDate), desc(pharmacySupplierPurchases.createdAt));

    res.json({
      success: true,
      data: {
        ...item,
        purchases: purchases.map((r) => ({ ...r.purchase, supplierName: r.supplierName, supplierPhone: r.supplierPhone })),
      },
    });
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
      sku: requestedSku,
      boxSellingPrice,
      dosageRuleId,
      dosageRule,
      dosageInstruction,
      dosageNote,
      maxDiscountPercent,
      imageUrl,
      documents,
    } = req.body;

    if (!name || !String(name).trim()) throw ApiError.badRequest("Medicine name is required.");
    if (!generic || !String(generic).trim()) throw ApiError.badRequest("Generic name is required.");
    if (!expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(expiryDate))) throw ApiError.badRequest("Expiry date is required (YYYY-MM-DD).");
    if (unitSellingPrice === undefined || unitSellingPrice === "" || Number(unitSellingPrice) < 0) {
      throw ApiError.badRequest("A valid selling price per unit is required.");
    }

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

    let unitBoxCost = Math.max(0, parseFloat(String(purchasePricePerBox || 0)) || 0);
    // only the total bill was typed: the buying price per box is bill ÷ boxes (otherwise profit thinks it was free)
    const billTyped = Math.max(0, parseFloat(String(totalPurchaseAmount ?? 0)) || 0);
    if (unitBoxCost === 0 && billTyped > 0 && finalBoxQty > 0) {
      unitBoxCost = Number((billTyped / finalBoxQty).toFixed(2));
    }

    // 13-digit SKU: the scanned manufacturer barcode, or an auto in-store code
    const autoSku = !String(requestedSku ?? "").trim();
    let sku = await resolveSku(requestedSku);

    const insertMedicine = (skuValue) => db
      .insert(medicines)
      .values({
        id: generateId("med"),
        sku: skuValue,
        boxSellingPrice:
          boxSellingPrice !== undefined && boxSellingPrice !== ""
            ? String(Math.max(0, Number(boxSellingPrice) || 0).toFixed(2))
            : String((Number(stripSellingPrice || Number(unitSellingPrice) * finalQuantityPerStrip) * finalQuantityPerBox).toFixed(2)),
        dosageRuleId: dosageRuleId || null,
        dosageRule: cleanText(dosageRule, 150) ?? null,
        dosageInstruction: cleanText(dosageInstruction, 300) ?? null,
        dosageNote: cleanText(dosageNote, 500) ?? null,
        maxDiscountPercent: parseMaxDiscount(maxDiscountPercent) ?? null,
        imageUrl: parseImageUrl(imageUrl) ?? null,
        documents: parseDocuments(documents) ?? [],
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
        expiryDate: String(expiryDate),
        minThresholdPieces: Number(minThresholdPieces),
        supplierId: matchedSupplier?.id || supplierId || null,
        supplier: matchedSupplier?.companyName || supplier || "Direct Supply",
        purchasePricePerBox: unitBoxCost.toFixed(2),
        branch,
      })
      .returning();

    let created;
    for (let attempt = 0; ; attempt++) {
      try {
        [created] = await insertMedicine(sku);
        break;
      } catch (err) {
        // two people saving at the same moment can pick the same auto SKU — take the next one
        if (autoSku && isUniqueViolation(err) && attempt < 4) {
          sku = await nextAutoSku();
          continue;
        }
        if (isUniqueViolation(err)) throw ApiError.conflict(`SKU ${sku} is already used by another medicine.`);
        throw err;
      }
    }

    // Automatically calculate & record Supplier Purchase Ledger entry for that date
    let supplierPurchase = null;
    if (matchedSupplier) {
      supplierPurchase = await recordSupplierPurchaseEntry({
      ...(await actorStamp(req)),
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

    if (updates.expiryDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(updates.expiryDate || ""))) throw ApiError.badRequest("Expiry date is required (YYYY-MM-DD).");
      updates.expiryDate = String(updates.expiryDate);
    }

    // SKU can be changed (e.g. to the manufacturer's barcode) but must stay valid & unique
    delete updates.id;
    delete updates.createdAt;
    if (updates.sku !== undefined) {
      updates.sku = await resolveSku(updates.sku, { exceptId: id });
    }
    for (const [key, max] of [["dosageRule", 150], ["dosageInstruction", 300], ["dosageNote", 500]]) {
      if (updates[key] !== undefined) updates[key] = cleanText(updates[key], max);
    }
    if (updates.dosageRuleId === "") updates.dosageRuleId = null;
    if (updates.maxDiscountPercent !== undefined) updates.maxDiscountPercent = parseMaxDiscount(updates.maxDiscountPercent);
    if (updates.imageUrl !== undefined) updates.imageUrl = parseImageUrl(updates.imageUrl);
    if (updates.documents !== undefined) updates.documents = parseDocuments(updates.documents);
    if (updates.boxSellingPrice !== undefined) {
      updates.boxSellingPrice = String(Math.max(0, Number(updates.boxSellingPrice) || 0).toFixed(2));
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
      ...(await actorStamp(req)),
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


/**
 * @desc Preview the next auto SKU (shown on the add screen; assigned for real on save)
 * @route GET /api/v1/medicines/sku/next
 */
export const getNextSku = async (req, res, next) => {
  try {
    res.json({ success: true, data: { sku: await nextAutoSku() } });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Find a medicine by scanned barcode / SKU (POS scanning)
 * @route GET /api/v1/medicines/sku/:sku
 */
export const getMedicineBySku = async (req, res, next) => {
  try {
    const code = String(req.params.sku || "").trim();
    const [item] = await db.select().from(medicines).where(eq(medicines.sku, code));
    if (!item) throw ApiError.notFound(`No medicine with barcode ${code}.`);
    res.json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Add stock to an existing medicine (by box, strip or piece) and record the
 *       purchase in the supplier ledger (total / paid / due are worked out here).
 * @route POST /api/v1/medicines/:id/restock
 */
export const restockMedicine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      unitType = "box",
      quantity,
      supplierId,
      purchasePricePerBox,
      totalAmount,
      paidAmount = 0,
      paymentMethod = "Cash",
      purchaseDate,
      batchNo,
      expiryDate,
      notes,
    } = req.body;

    const [med] = await db.select().from(medicines).where(eq(medicines.id, id));
    if (!med) throw ApiError.notFound("Medicine not found.");

    if (!["box", "strip", "piece"].includes(unitType)) throw ApiError.badRequest("Unit must be box, strip or piece.");
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) throw ApiError.badRequest("Quantity must be a whole number above 0.");
    if (!supplierId) throw ApiError.badRequest("Choose the supplier you bought from.");
    if (purchaseDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(purchaseDate))) throw ApiError.badRequest("Purchase date must be YYYY-MM-DD.");
    if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(expiryDate))) throw ApiError.badRequest("Expiry date must be YYYY-MM-DD.");

    const pharmacyId = extractOptionalPharmacyId(req) || 1001;
    const supplier = await resolveSupplierForMedicine({ pharmacyId, supplierId });
    if (!supplier) throw ApiError.badRequest("Supplier not found.");

    const perStrip = Math.max(1, Number(med.quantityPerStrip || med.piecePerPacket) || 1);
    const perBox = Math.max(1, Number(med.quantityPerBox || med.packetPerCarton) || 1); // strips per box
    const piecesPerBox = perStrip * perBox;
    const piecesPerUnit = unitType === "box" ? piecesPerBox : unitType === "strip" ? perStrip : 1;
    const addedPieces = qty * piecesPerUnit;

    // new price per box (blank = keep the previous price)
    const hasNewPrice = purchasePricePerBox !== undefined && purchasePricePerBox !== null && purchasePricePerBox !== "";
    let boxPrice = hasNewPrice ? Number(purchasePricePerBox) : Number(med.purchasePricePerBox || 0);
    if (!Number.isFinite(boxPrice) || boxPrice < 0) throw ApiError.badRequest("Purchase price is not valid.");

    const autoTotal = Number(((addedPieces / piecesPerBox) * boxPrice).toFixed(2));
    const hasTotal = totalAmount !== undefined && totalAmount !== null && totalAmount !== "";
    const bill = hasTotal ? Number(totalAmount) : autoTotal;
    if (!Number.isFinite(bill) || bill < 0) throw ApiError.badRequest("Total bill is not valid.");
    const paid = Number(paidAmount) || 0;
    if (paid < 0 || paid > bill + 0.001) throw ApiError.badRequest("Paid amount cannot be more than the total bill.");
    // only the bill was given: work the box price out from it
    if (boxPrice === 0 && bill > 0) boxPrice = Number(((bill / addedPieces) * piecesPerBox).toFixed(2));

    const newTotalPieces = Number(med.totalPieces || 0) + addedPieces;
    const updates = {
      totalPieces: newTotalPieces,
      cartonQty: Math.floor(newTotalPieces / piecesPerBox),
      purchasePricePerBox: boxPrice.toFixed(2),
      supplierId: supplier.id,
      supplier: supplier.companyName,
    };
    if (batchNo && String(batchNo).trim()) updates.batchNo = String(batchNo).trim().slice(0, 50);
    if (expiryDate) updates.expiryDate = String(expiryDate);

    const [updated] = await db.update(medicines).set(updates).where(eq(medicines.id, id)).returning();

    const unitLabel =
      unitType === "box" ? med.mainPackaging || "Box" : unitType === "strip" ? med.subPackaging || "Strip" : med.smallestUnit || "Piece";
    const purchase = await recordSupplierPurchaseEntry({
      ...(await actorStamp(req)),
      pharmacyId,
      supplierId: supplier.id,
      medicineId: med.id,
      medicineName: med.name,
      generic: med.generic,
      batchNo: updated.batchNo,
      purchaseDate,
      boxQty: Math.floor(addedPieces / piecesPerBox),
      quantityPerBox: perBox,
      quantityPerStrip: perStrip,
      totalPieces: addedPieces,
      mainPackaging: med.mainPackaging,
      subPackaging: med.subPackaging,
      smallestUnit: med.smallestUnit,
      purchasePricePerBox: boxPrice,
      totalAmount: bill,
      paidAmount: paid,
      paymentMethod,
      notes: [`Restock: ${qty} ${unitLabel}`, notes && String(notes).trim()].filter(Boolean).join(" — "),
    });

    res.status(201).json({
      success: true,
      message: `${qty} ${unitLabel} added to ${med.name}.`,
      data: updated,
      purchase,
    });
  } catch (error) {
    next(error);
  }
};
