import { Router } from "express";
import {
  categoryHandlers,
  genericHandlers,
  rackHandlers,
  dosageRuleHandlers,
} from "../controllers/pharmacyCatalog.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";
import { requirePermission } from "../utils/permissions.js";

const buildCatalogRouter = (handlers) => {
  const router = Router({ mergeParams: true });
  router.use(verifyPharmacyAccess);
  router.post("/seed-defaults", handlers.seedDefaults);
  const canEdit = requirePermission("product_settings", "stock_in");
  router.route("/").get(handlers.list).post(canEdit, handlers.create);
  router.route("/:id").put(canEdit, handlers.update).delete(canEdit, handlers.remove);
  return router;
};

export const categoryRoutes = buildCatalogRouter(categoryHandlers);
export const genericRoutes = buildCatalogRouter(genericHandlers);
export const rackRoutes = buildCatalogRouter(rackHandlers);
export const dosageRuleRoutes = buildCatalogRouter(dosageRuleHandlers);
