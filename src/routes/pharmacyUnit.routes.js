import { Router } from "express";
import {
  getPharmacyUnits,
  seedDefaultPharmacyUnits,
  createPharmacyUnit,
  updatePharmacyUnit,
  deletePharmacyUnit,
} from "../controllers/pharmacyUnit.controller.js";
import { verifyPharmacyAccess } from "../middleware/pharmacyAuth.js";

const router = Router({ mergeParams: true });

router.use(verifyPharmacyAccess);

router.post("/seed-defaults", seedDefaultPharmacyUnits);

router.route("/")
  .get(getPharmacyUnits)
  .post(createPharmacyUnit);

router.route("/:id")
  .put(updatePharmacyUnit)
  .delete(deletePharmacyUnit);

export default router;
