import { db } from "../db/index.js";
import {
  pharmacySuppliers,
  pharmacySupplierPurchases,
  pharmacySupplierPayments,
} from "../db/schema.js";
import { eq, and, asc, desc, ilike, gt } from "drizzle-orm";
import { generateId } from "./generateId.js";

/**
 * Find a registered supplier by ID or exact/case-insensitive company name for a pharmacy
 */
export const resolveSupplierForMedicine = async ({ pharmacyId, supplierId, supplierName }) => {
  if (supplierId) {
    const [byId] = await db
      .select()
      .from(pharmacySuppliers)
      .where(and(eq(pharmacySuppliers.pharmacyId, pharmacyId), eq(pharmacySuppliers.id, supplierId)));
    if (byId) return byId;
  }

  if (supplierName && supplierName.trim()) {
    const [byName] = await db
      .select()
      .from(pharmacySuppliers)
      .where(
        and(
          eq(pharmacySuppliers.pharmacyId, pharmacyId),
          ilike(pharmacySuppliers.companyName, supplierName.trim())
        )
      );
    if (byName) return byName;
  }

  return null;
};

/**
 * Record a stock-in purchase entry for a registered supplier and log initial payment if > 0
 */
export const recordSupplierPurchaseEntry = async ({
  pharmacyId,
  supplierId,
  medicineId = null,
  medicineName,
  generic = null,
  batchNo = null,
  purchaseDate,
  boxQty = 0,
  quantityPerBox = 10,
  quantityPerStrip = 10,
  totalPieces = 0,
  mainPackaging = "Box",
  subPackaging = "Strip",
  smallestUnit = "Tablet",
  purchasePricePerBox = 0,
  totalAmount,
  paidAmount = 0,
  paymentMethod = "Cash",
  notes = null,
  createdById = null,
  createdByName = null,
}) => {
  const dateStr = (purchaseDate && String(purchaseDate).trim()) || new Date().toISOString().slice(0, 10);
  const voucherNo = `VOU-${dateStr.replace(/-/g, "")}`;

  const qBoxes = Math.max(0, Number(boxQty) || 0);
  const unitBoxCost = Math.max(0, parseFloat(String(purchasePricePerBox || 0)) || 0);
  const totalBill =
    totalAmount !== undefined && totalAmount !== null && totalAmount !== ""
      ? Math.max(0, parseFloat(String(totalAmount)) || 0)
      : Number((qBoxes * unitBoxCost).toFixed(2));

  const paid = Math.min(totalBill, Math.max(0, parseFloat(String(paidAmount || 0)) || 0));
  const due = Math.max(0, Number((totalBill - paid).toFixed(2)));
  const effectiveBoxCost =
    unitBoxCost > 0 ? unitBoxCost : qBoxes > 0 ? Number((totalBill / qBoxes).toFixed(2)) : 0;

  const purchaseId = generateId("sp");

  const [createdPurchase] = await db
    .insert(pharmacySupplierPurchases)
    .values({
      id: purchaseId,
      pharmacyId,
      supplierId,
      medicineId,
      medicineName: String(medicineName || "").trim(),
      generic: generic ? String(generic).trim() : null,
      batchNo: batchNo ? String(batchNo).trim() : null,
      purchaseDate: dateStr,
      voucherNo,
      boxQty: qBoxes,
      quantityPerBox: Math.max(1, Number(quantityPerBox) || 10),
      quantityPerStrip: Math.max(1, Number(quantityPerStrip) || 10),
      totalPieces: Math.max(0, Number(totalPieces) || 0),
      mainPackaging: mainPackaging || "Box",
      subPackaging: subPackaging || "Strip",
      smallestUnit: smallestUnit || "Tablet",
      purchasePricePerBox: effectiveBoxCost.toFixed(2),
      totalAmount: totalBill.toFixed(2),
      paidAmount: paid.toFixed(2),
      dueAmount: due.toFixed(2),
      paymentMethod: paymentMethod || "Cash",
      notes: notes ? String(notes).trim() : null,
      createdById: createdById ? String(createdById).slice(0, 64) : null,
      createdByName: createdByName ? String(createdByName).slice(0, 255) : null,
    })
    .returning();

  // Record initial payment in ledger if paid > 0
  if (paid > 0) {
    const receiptNo = `PAY-${dateStr.replace(/-/g, "")}-${Math.floor(1000 + Math.random() * 9000)}`;
    await db.insert(pharmacySupplierPayments).values({
      id: generateId("spay"),
      pharmacyId,
      supplierId,
      purchaseId,
      paymentDate: dateStr,
      receiptNo,
      amount: paid.toFixed(2),
      paymentMethod: paymentMethod || "Cash",
      note: notes ? `${notes} (Stock-in: ${medicineName})` : `Stock-in payment for ${medicineName}`,
    });
  }

  return createdPurchase;
};

/**
 * Record a due payment against a supplier and distribute across unpaid purchase entries
 */
export const allocateSupplierPayment = async ({
  pharmacyId,
  supplierId,
  amount,
  paymentDate,
  paymentMethod = "Cash",
  note = null,
  targetDate = null,
}) => {
  const dateStr = (paymentDate && String(paymentDate).trim()) || new Date().toISOString().slice(0, 10);
  const payAmount = Math.max(0, parseFloat(String(amount || 0)) || 0);
  const receiptNo = `PAY-${dateStr.replace(/-/g, "")}-${Math.floor(1000 + Math.random() * 9000)}`;

  // 1. Insert payment log entry
  const [createdPayment] = await db
    .insert(pharmacySupplierPayments)
    .values({
      id: generateId("spay"),
      pharmacyId,
      supplierId,
      purchaseId: null,
      paymentDate: dateStr,
      receiptNo,
      amount: payAmount.toFixed(2),
      paymentMethod: paymentMethod || "Cash",
      note: note?.trim() || (targetDate ? `Due settlement for ${targetDate}` : "Due payment settlement"),
    })
    .returning();

  // 2. Allocate across unpaid purchase entries (targetDate first if provided, else oldest FIFO)
  const unpaidRows = await db
    .select()
    .from(pharmacySupplierPurchases)
    .where(
      and(
        eq(pharmacySupplierPurchases.pharmacyId, pharmacyId),
        eq(pharmacySupplierPurchases.supplierId, supplierId),
        gt(pharmacySupplierPurchases.dueAmount, "0")
      )
    )
    .orderBy(asc(pharmacySupplierPurchases.purchaseDate), asc(pharmacySupplierPurchases.createdAt));

  if (targetDate) {
    unpaidRows.sort((a, b) => {
      const aMatch = a.purchaseDate === targetDate ? 0 : 1;
      const bMatch = b.purchaseDate === targetDate ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  let remaining = payAmount;
  for (const row of unpaidRows) {
    if (remaining <= 0) break;
    const rowDue = parseFloat(String(row.dueAmount || 0));
    const rowPaid = parseFloat(String(row.paidAmount || 0));
    if (rowDue <= 0) continue;

    const applied = Math.min(remaining, rowDue);
    const newPaid = (rowPaid + applied).toFixed(2);
    const newDue = Math.max(0, rowDue - applied).toFixed(2);

    await db
      .update(pharmacySupplierPurchases)
      .set({ paidAmount: newPaid, dueAmount: newDue })
      .where(eq(pharmacySupplierPurchases.id, row.id));

    remaining = Number((remaining - applied).toFixed(2));
  }

  return createdPayment;
};

/**
 * Compute full history, daily grouped vouchers, and overall summary for a supplier
 */
export const buildSupplierHistoryData = async (pharmacyId, supplierId) => {
  const [purchases, payments] = await Promise.all([
    db
      .select()
      .from(pharmacySupplierPurchases)
      .where(
        and(
          eq(pharmacySupplierPurchases.pharmacyId, pharmacyId),
          eq(pharmacySupplierPurchases.supplierId, supplierId)
        )
      )
      .orderBy(desc(pharmacySupplierPurchases.purchaseDate), desc(pharmacySupplierPurchases.createdAt)),
    db
      .select()
      .from(pharmacySupplierPayments)
      .where(
        and(
          eq(pharmacySupplierPayments.pharmacyId, pharmacyId),
          eq(pharmacySupplierPayments.supplierId, supplierId)
        )
      )
      .orderBy(desc(pharmacySupplierPayments.paymentDate), desc(pharmacySupplierPayments.createdAt)),
  ]);

  let totalBilled = 0;
  let totalAllocatedPaid = 0;
  let totalBoxes = 0;
  const dateMap = new Map();

  for (const item of purchases) {
    const itemTotal = parseFloat(String(item.totalAmount || 0));
    const itemPaid = parseFloat(String(item.paidAmount || 0));
    const itemDue = parseFloat(String(item.dueAmount || 0));
    const boxes = Number(item.boxQty || 0);

    totalBilled += itemTotal;
    totalAllocatedPaid += itemPaid;
    totalBoxes += boxes;

    const dateKey = item.purchaseDate;
    if (!dateMap.has(dateKey)) {
      dateMap.set(dateKey, {
        date: dateKey,
        voucherNo: item.voucherNo || `VOU-${dateKey.replace(/-/g, "")}`,
        itemsCount: 0,
        totalBoxes: 0,
        totalAmount: 0,
        paidAmount: 0,
        dueAmount: 0,
        items: [],
      });
    }

    const group = dateMap.get(dateKey);
    group.itemsCount += 1;
    group.totalBoxes += boxes;
    group.totalAmount = Number((group.totalAmount + itemTotal).toFixed(2));
    group.paidAmount = Number((group.paidAmount + itemPaid).toFixed(2));
    group.dueAmount = Number((group.dueAmount + itemDue).toFixed(2));
    group.items.push(item);
  }

  const totalPaymentsLogged = payments.reduce((sum, p) => sum + parseFloat(String(p.amount || 0)), 0);
  const effectivePaid = Math.max(totalAllocatedPaid, totalPaymentsLogged);
  const totalDue = Math.max(0, Number((totalBilled - effectivePaid).toFixed(2)));
  const advanceBalance = effectivePaid > totalBilled ? Number((effectivePaid - totalBilled).toFixed(2)) : 0;

  const dailyVouchers = Array.from(dateMap.values()).sort((a, b) => b.date.localeCompare(a.date));

  return {
    summary: {
      totalBilled: Number(totalBilled.toFixed(2)),
      totalPaid: Number(effectivePaid.toFixed(2)),
      totalDue,
      advanceBalance,
      totalItems: purchases.length,
      totalBoxes,
      supplyDaysCount: dailyVouchers.length,
    },
    dailyVouchers,
    payments,
  };
};
