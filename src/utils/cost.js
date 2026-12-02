import { inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { medicines, pharmacySupplierPurchases as P } from "../db/schema.js";

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Buying cost of one piece from the medicine's own box price */
export const boxPriceCostPerPiece = (med) => {
  if (!med) return 0;
  const perStrip = Math.max(1, num(med.quantityPerStrip || med.piecePerPacket) || 1);
  const perBox = Math.max(1, num(med.quantityPerBox || med.packetPerCarton) || 1);
  return num(med.purchasePricePerBox) / (perStrip * perBox);
};

/** Pieces taken from stock for one invoice line */
export const piecesOf = (item) =>
  num(item.piecesDeducted) || num(item.quantity) * (item.unitType === "strip" ? Math.max(1, num(item.piecePerPacket) || 1) : 1);

/**
 * Real buying cost per piece for medicines:
 *  1. average of what was actually paid to suppliers (all stock-ins / restocks), else
 *  2. the medicine's buying price per box.
 * Returns { costOf(id), med(id), medicines }.
 */
export const loadCostResolver = async (medicineIds = null) => {
  const ids = medicineIds ? [...new Set(medicineIds.filter(Boolean))] : null;
  if (ids && ids.length === 0) return { costOf: () => 0, med: () => undefined, medicines: [] };

  const [meds, avgs] = await Promise.all([
    ids ? db.select().from(medicines).where(inArray(medicines.id, ids)) : db.select().from(medicines),
    db
      .select({
        medicineId: P.medicineId,
        amount: sql`coalesce(sum(${P.totalAmount}), 0)`.mapWith(Number),
        pieces: sql`coalesce(sum(${P.totalPieces}), 0)`.mapWith(Number),
      })
      .from(P)
      .where(ids ? inArray(P.medicineId, ids) : sql`${P.medicineId} is not null`)
      .groupBy(P.medicineId),
  ]);
  const medById = new Map(meds.map((m) => [m.id, m]));
  const avgById = new Map(avgs.filter((a) => a.pieces > 0 && a.amount > 0).map((a) => [a.medicineId, a.amount / a.pieces]));

  return {
    costOf: (id) => avgById.get(id) ?? boxPriceCostPerPiece(medById.get(id)),
    med: (id) => medById.get(id),
    medicines: meds,
  };
};

/** Cost of one sold line: the cost saved at sale time if it is real (> 0), otherwise the resolved cost */
export const lineCost = (item, resolver) => {
  const saved = num(item.costAmount);
  if (saved > 0) return { cost: saved, estimated: false };
  const cost = resolver.costOf(item.medicineId) * piecesOf(item);
  return { cost, estimated: true, unknown: cost <= 0 };
};
