import { Router } from "express";

import authRoutes from "./auth.routes.js";
import healthRoutes from "./health.routes.js";
import departmentRoutes from "./department.routes.js";
import doctorRoutes from "./doctor.routes.js";
import expenseRoutes from "./expense.routes.js";
import staffRoutes from "./staff.routes.js";
import equipmentRoutes from "./equipment.routes.js";
import uploadRoutes from "./upload.routes.js";
import roomRoutes from "./room.routes.js";
import operationRoutes from "./operation.routes.js";
import testRoutes from "./test.routes.js";
import patientRoutes from "./patient.routes.js";
import admissionRoutes from "./admission.routes.js";
import diagnosticInvoiceRoutes from "./diagnosticInvoice.routes.js";
import appointmentRoutes from "./appointment.routes.js";
import shareholderRoutes from "./shareholder.routes.js";
import sharePlanRoutes from "./sharePlan.routes.js";
import dashboardRoutes from "./dashboard.routes.js";
import pharmacyRoutes from "./pharmacy.routes.js";
import pharmacyUserRoutes from "./pharmacyUser.routes.js";
import pharmacyAuthRoutes from "./pharmacyAuth.routes.js";
import medicineRoutes from "./medicine.routes.js";
import pharmacyInvoiceRoutes from "./pharmacyInvoice.routes.js";
import pharmacyCustomerRoutes from "./pharmacyCustomer.routes.js";
import packagingPresetRoutes from "./packagingPreset.routes.js";
import pharmacySupplierRoutes from "./pharmacySupplier.routes.js";
import pharmacyUnitRoutes from "./pharmacyUnit.routes.js";
import {
  categoryRoutes,
  genericRoutes,
  rackRoutes,
  dosageRuleRoutes,
} from "./pharmacyCatalog.routes.js";
import pharmacyPurchaseRoutes from "./pharmacyPurchase.routes.js";
import pharmacyUploadRoutes from "./pharmacyUpload.routes.js";
import pharmacyReportRoutes from "./pharmacyReport.routes.js";
import pharmacyExpenseRoutes from "./pharmacyExpense.routes.js";
import pharmacySellerRoutes from "./pharmacySeller.routes.js";
import pharmacyResetRoutes from "./pharmacyReset.routes.js";
import customerAuthRoutes from "./customerAuth.routes.js";
import shopRoutes from "./shop.routes.js";
import onlineOrderRoutes from "./onlineOrder.routes.js";
import pushTokenRoutes from "./pushToken.routes.js";

// API v1 — mounted at /api/v1 in app.js
const router = Router();

router.use("/auth", authRoutes);
router.use("/health", healthRoutes);
router.use("/departments", departmentRoutes);
router.use("/doctors", doctorRoutes);
router.use("/expenses", expenseRoutes);
router.use("/staff", staffRoutes);
router.use("/equipment", equipmentRoutes);
router.use("/rooms", roomRoutes);
router.use("/operations", operationRoutes);
router.use("/tests", testRoutes);
router.use("/patients", patientRoutes);
router.use("/admissions", admissionRoutes);
router.use("/diagnostic-invoices", diagnosticInvoiceRoutes);
router.use("/appointments", appointmentRoutes);
router.use("/serials", appointmentRoutes);
router.use("/shareholders", shareholderRoutes);
router.use("/share-plans", sharePlanRoutes);
router.use("/dashboard", dashboardRoutes);

// Pharmacy system (separate auth from hospital users)
router.use("/pharmacy-auth", pharmacyAuthRoutes);
router.use("/pharmacies/:pharmacyId/users", pharmacyUserRoutes); // before /pharmacies
router.use("/pharmacies/:pharmacyId/customers", pharmacyCustomerRoutes);
router.use("/pharmacy-customers", pharmacyCustomerRoutes);
router.use("/pharmacies/:pharmacyId/packaging-presets", packagingPresetRoutes);
router.use("/pharmacy-packaging-presets", packagingPresetRoutes);
router.use("/pharmacies/:pharmacyId/suppliers", pharmacySupplierRoutes);
router.use("/pharmacy-suppliers", pharmacySupplierRoutes);
router.use("/pharmacies/:pharmacyId/units", pharmacyUnitRoutes);
router.use("/pharmacy-units", pharmacyUnitRoutes);
router.use("/pharmacies/:pharmacyId/categories", categoryRoutes);
router.use("/pharmacy-categories", categoryRoutes);
router.use("/pharmacies/:pharmacyId/generics", genericRoutes);
router.use("/pharmacy-generics", genericRoutes);
router.use("/pharmacies/:pharmacyId/racks", rackRoutes);
router.use("/pharmacy-racks", rackRoutes);
router.use("/pharmacies/:pharmacyId/dosage-rules", dosageRuleRoutes);
router.use("/pharmacy-dosage-rules", dosageRuleRoutes);
router.use("/pharmacies/:pharmacyId/purchases", pharmacyPurchaseRoutes);
router.use("/pharmacy-purchases", pharmacyPurchaseRoutes);
router.use("/pharmacy-uploads", pharmacyUploadRoutes);
router.use("/pharmacy-reports", pharmacyReportRoutes);
router.use("/pharmacy-expenses", pharmacyExpenseRoutes);
router.use("/pharmacy-sellers", pharmacySellerRoutes);
router.use("/pharmacy-data-reset", pharmacyResetRoutes);
router.use("/pharmacies", pharmacyRoutes);
router.use("/medicines", medicineRoutes);
router.use("/pharmacy-invoices", pharmacyInvoiceRoutes);
router.use("/upload", uploadRoutes);

// Customer app (members): login, shop, orders — and push notifications for every app user
router.use("/customer-auth", customerAuthRoutes);
router.use("/shop", shopRoutes);
router.use("/online-orders", onlineOrderRoutes);
router.use("/push-tokens", pushTokenRoutes);

export default router;
