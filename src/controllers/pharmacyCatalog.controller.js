import { db } from "../db/index.js";
import {
  pharmacyCategories,
  pharmacyGenerics,
  pharmacyRacks,
} from "../db/schema.js";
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

export const DEFAULT_CATEGORIES = [
  { name: "Tablet", description: "Oral compressed tablets" },
  { name: "Capsule", description: "Oral gelatin capsules" },
  { name: "Syrup", description: "Oral liquid syrups & solutions" },
  { name: "Suspension", description: "Pediatric & oral suspensions" },
  { name: "Eye Drops", description: "Ophthalmic sterile drops" },
  { name: "Ointment", description: "Topical & ophthalmic ointments / creams" },
  { name: "Injection", description: "IV / IM ampoules & vials" },
  { name: "Inhaler", description: "Respiratory inhalers & rotacaps" },
  { name: "Sachet", description: "Oral powder & ORS sachets" },
  { name: "Suppository", description: "Rectal / vaginal suppositories" },
  { name: "Surgical", description: "Syringes, bandages, cotton & consumables" },
  { name: "Nebulizer", description: "Nebulizer respules & solutions" },
  { name: "Contact Lens", description: "Optical lenses & lens care solutions" },
];

export const DEFAULT_GENERICS = [
  { name: "Paracetamol", therapeuticClass: "Analgesic & Antipyretic" },
  { name: "Paracetamol + Caffeine", therapeuticClass: "Analgesic" },
  { name: "Omeprazole", therapeuticClass: "PPI / Gastric" },
  { name: "Esomeprazole", therapeuticClass: "PPI / Gastric" },
  { name: "Azithromycin", therapeuticClass: "Antibiotic (Macrolide)" },
  { name: "Cefixime", therapeuticClass: "Antibiotic (Cephalosporin)" },
  { name: "Moxifloxacin 0.5%", therapeuticClass: "Ophthalmic Antibiotic" },
  { name: "Carboxymethylcellulose 0.5%", therapeuticClass: "Ophthalmic Lubricant / Tear" },
  { name: "Timolol + Dorzolamide", therapeuticClass: "Ophthalmic Antiglaucoma" },
  { name: "Nepafenac 0.1%", therapeuticClass: "Ophthalmic NSAID" },
  { name: "Fexofenadine", therapeuticClass: "Antihistamine" },
  { name: "Montelukast", therapeuticClass: "Respiratory" },
];

export const DEFAULT_RACKS = [
  { name: "Rack A-1", zone: "Room Temp", description: "Oral Tablets & Painkillers" },
  { name: "Rack A-2", zone: "Room Temp", description: "Capsules, Gastric & Antibiotics" },
  { name: "Shelf B-1 (Ophthalmic)", zone: "Room Temp", description: "Eye Drops, Eye Ointments & Lens Care" },
  { name: "Shelf C-1", zone: "Room Temp", description: "Syrups, Suspensions & Pediatrics" },
  { name: "Fridge Zone 1", zone: "Cold Storage (2-8°C)", description: "Insulin, Refrigerated Eye Drops & Vaccines" },
  { name: "Surgical Counter D-1", zone: "Counter / OTC", description: "Surgical Consumables, Bandages & Nebulizers" },
];

/**
 * Shared parameterized CRUD factory for simple pharmacy-scoped catalog tables
 */
const makeCatalogHandlers = ({
  table,
  idPrefix,
  label,
  extraField,
  extraBodyKeys = [],
  defaults = [],
}) => {
  const list = async (req, res, next) => {
    try {
      const pharmacyId = resolvePharmacyId(req);
      const { page, limit, offset } = getPagination(req.query, 10);
      const { search, isActive } = req.query;

      const conditions = [eq(table.pharmacyId, pharmacyId)];

      if (search && search.trim()) {
        const term = `%${search.trim()}%`;
        conditions.push(
          extraField
            ? or(ilike(table.name, term), ilike(table[extraField], term))
            : ilike(table.name, term)
        );
      }

      if (isActive !== undefined && isActive !== "all") {
        conditions.push(eq(table.isActive, isActive === "true" || isActive === true));
      }

      const where = combineConditions(conditions);

      const [rows, [{ total }]] = await Promise.all([
        db
          .select()
          .from(table)
          .where(where)
          .orderBy(desc(table.createdAt))
          .limit(limit)
          .offset(offset),
        db.select({ total: sql`count(*)`.mapWith(Number) }).from(table).where(where),
      ]);

      res.json({
        success: true,
        data: rows,
        pagination: buildPaginationMeta(total, page, limit),
      });
    } catch (error) {
      next(error);
    }
  };

  const create = async (req, res, next) => {
    try {
      const pharmacyId = resolvePharmacyId(req);
      const { name, isActive = true } = req.body;

      if (!name || !name.trim()) {
        throw ApiError.badRequest(`${label} name is required.`);
      }

      const values = {
        id: generateId(idPrefix),
        pharmacyId,
        name: name.trim(),
        isActive: Boolean(isActive),
      };

      for (const key of extraBodyKeys) {
        if (req.body[key] !== undefined) {
          values[key] = req.body[key] ? String(req.body[key]).trim() : null;
        }
      }

      const [created] = await db.insert(table).values(values).returning();

      res.status(201).json({
        success: true,
        message: `${label} '${created.name}' created successfully.`,
        data: created,
      });
    } catch (error) {
      next(error);
    }
  };

  const update = async (req, res, next) => {
    try {
      const pharmacyId = resolvePharmacyId(req);
      const { id } = req.params;

      const [existing] = await db
        .select()
        .from(table)
        .where(and(eq(table.pharmacyId, pharmacyId), eq(table.id, id)));

      if (!existing) {
        throw ApiError.notFound(`${label} not found.`);
      }

      const updates = { updatedAt: new Date() };
      if (req.body.name !== undefined) {
        if (!req.body.name.trim()) throw ApiError.badRequest(`${label} name cannot be empty.`);
        updates.name = req.body.name.trim();
      }
      if (req.body.isActive !== undefined) {
        updates.isActive = Boolean(req.body.isActive);
      }
      for (const key of extraBodyKeys) {
        if (req.body[key] !== undefined) {
          updates[key] = req.body[key] ? String(req.body[key]).trim() : null;
        }
      }

      const [updated] = await db
        .update(table)
        .set(updates)
        .where(and(eq(table.pharmacyId, pharmacyId), eq(table.id, id)))
        .returning();

      res.json({
        success: true,
        message: `${label} '${updated.name}' updated.`,
        data: updated,
      });
    } catch (error) {
      next(error);
    }
  };

  const remove = async (req, res, next) => {
    try {
      const pharmacyId = resolvePharmacyId(req);
      const { id } = req.params;

      const [deleted] = await db
        .delete(table)
        .where(and(eq(table.pharmacyId, pharmacyId), eq(table.id, id)))
        .returning();

      if (!deleted) {
        throw ApiError.notFound(`${label} not found.`);
      }

      res.json({
        success: true,
        message: `${label} '${deleted.name}' deleted.`,
      });
    } catch (error) {
      next(error);
    }
  };

  const seedDefaults = async (req, res, next) => {
    try {
      const pharmacyId = resolvePharmacyId(req);
      const existing = await db
        .select({ name: table.name })
        .from(table)
        .where(eq(table.pharmacyId, pharmacyId));

      const existingSet = new Set(existing.map((r) => r.name.toLowerCase()));
      const toInsert = defaults
        .filter((d) => !existingSet.has(d.name.toLowerCase()))
        .map((d) => ({
          id: generateId(idPrefix),
          pharmacyId,
          ...d,
          isActive: true,
        }));

      if (toInsert.length > 0) {
        await db.insert(table).values(toInsert);
      }

      res.status(201).json({
        success: true,
        message:
          toInsert.length > 0
            ? `${toInsert.length} default ${label.toLowerCase()}s loaded.`
            : `All default ${label.toLowerCase()}s already exist.`,
        insertedCount: toInsert.length,
      });
    } catch (error) {
      next(error);
    }
  };

  return { list, create, update, remove, seedDefaults };
};

export const categoryHandlers = makeCatalogHandlers({
  table: pharmacyCategories,
  idPrefix: "cat",
  label: "Category",
  extraField: "description",
  extraBodyKeys: ["description"],
  defaults: DEFAULT_CATEGORIES,
});

export const genericHandlers = makeCatalogHandlers({
  table: pharmacyGenerics,
  idPrefix: "gen",
  label: "Generic Formula",
  extraField: "therapeuticClass",
  extraBodyKeys: ["therapeuticClass"],
  defaults: DEFAULT_GENERICS,
});

export const rackHandlers = makeCatalogHandlers({
  table: pharmacyRacks,
  idPrefix: "rack",
  label: "Rack / Shelf",
  extraField: "zone",
  extraBodyKeys: ["zone", "description"],
  defaults: DEFAULT_RACKS,
});
