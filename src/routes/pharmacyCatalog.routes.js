import { Router } from "express";
import {
  categoryHandlers,
  genericHandlers,
  rackHandlers,
  dosageRuleHandlers,
} from "../controllers/pharmacyCatalog.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

const buildCatalogRouter = (handlers) => {
  const router = Router({ mergeParams: true });
  router.use(verifyPharmacyAccess);
  router.post("/seed-defaults", handlers.seedDefaults);
  router.route("/").get(handlers.list).post(handlers.create);
  router.route("/:id").put(handlers.update).delete(handlers.remove);
  return router;
};

export const categoryRoutes = buildCatalogRouter(categoryHandlers);
export const genericRoutes = buildCatalogRouter(genericHandlers);
export const rackRoutes = buildCatalogRouter(rackHandlers);
export const dosageRuleRoutes = buildCatalogRouter(dosageRuleHandlers);
