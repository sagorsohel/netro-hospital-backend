import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { appCustomers, medicineReminders, pharmacies, pharmacyCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { generateId } from "../utils/generateId.js";
import { samePhone } from "../utils/phone.js";
import { cleanReminderInput, dhakaNow, reminderView, remindersChanged, doseLine } from "../utils/reminders.js";

/**
 * Medicine reminders — the MAIN BRANCH sets them for a customer who uses the app.
 * Routes live under /pharmacy-customers/:id/reminders (pharmacy) and /shop/reminders (customer).
 */

// same rule as the Customers pages
const resolvePharmacyId = (req) => Number(req.actor?.pharmacyId || Number(req.query?.pharmacyId) || Number(req.body?.pharmacyId) || 1001);

/** this pharmacy must be the main branch; returns the customer and their app account */
const loadForReminders = async (req) => {
  const pharmacyId = resolvePharmacyId(req);
  const [ph] = await db.select({ id: pharmacies.id, isMainBranch: pharmacies.isMainBranch }).from(pharmacies).where(eq(pharmacies.id, pharmacyId));
  if (!ph?.isMainBranch) throw ApiError.forbidden("Medicine reminders are set by the main branch only.");
  const [customer] = await db
    .select()
    .from(pharmacyCustomers)
    .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, String(req.params.id))));
  if (!customer) throw ApiError.notFound("Customer not found in this pharmacy.");
  const [account] = await db.select().from(appCustomers).where(samePhone(appCustomers.phone, customer.phone)).limit(1);
  return { pharmacyId, customer, account: account || null };
};

const needAccount = (account) => {
  if (!account || !account.isActive) {
    throw ApiError.badRequest(
      "This customer doesn't use the app yet. Give app membership first (or they can create an account in the app with this phone number)."
    );
  }
};

const listFor = (appCustomerId) =>
  db.select().from(medicineReminders).where(eq(medicineReminders.appCustomerId, appCustomerId)).orderBy(desc(medicineReminders.isActive), asc(medicineReminders.startDate), asc(medicineReminders.createdAt));

/**
 * @desc A customer's medicine reminders (+ whether their phone has set the alarms)
 * @route GET /api/v1/pharmacy-customers/:id/reminders
 */
export const getCustomerReminders = async (req, res, next) => {
  try {
    const { account } = await loadForReminders(req);
    const today = dhakaNow().date;
    const rows = account ? await listFor(account.id) : [];
    res.json({
      success: true,
      data: {
        hasApp: Boolean(account?.isActive),
        phoneSynced: Boolean(account && account.remindersSyncedVersion >= account.remindersVersion && account.remindersSyncedUntil),
        reminders: rows.map((r) => reminderView(r, today)),
      },
    });
  } catch (e) {
    next(e);
  }
};

/** @route POST /api/v1/pharmacy-customers/:id/reminders */
export const createCustomerReminder = async (req, res, next) => {
  try {
    const { pharmacyId, account } = await loadForReminders(req);
    needAccount(account);
    const data = cleanReminderInput(req.body);
    const now = new Date();
    const [row] = await db
      .insert(medicineReminders)
      .values({
        id: generateId("rem"),
        appCustomerId: account.id,
        pharmacyId,
        ...data,
        createdById: req.actor?.id ? String(req.actor.id) : null,
        createdByName: req.actor?.name || null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await remindersChanged(account.id, {
      title: "💊 New medicine reminder",
      body: `${doseLine(row)} — ${row.times.join(", ")}. Open the app to turn on the alarm.`,
    });
    res.status(201).json({ success: true, message: `Reminder added for ${row.medicineName}. The customer's app will ring at ${row.times.join(", ")}.`, data: reminderView(row) });
  } catch (e) {
    next(e);
  }
};

const loadReminder = async (req, account) => {
  const [r] = await db
    .select()
    .from(medicineReminders)
    .where(and(eq(medicineReminders.id, String(req.params.reminderId)), eq(medicineReminders.appCustomerId, account?.id || "-")));
  if (!r) throw ApiError.notFound("Reminder not found.");
  return r;
};

/** @route PUT /api/v1/pharmacy-customers/:id/reminders/:reminderId */
export const updateCustomerReminder = async (req, res, next) => {
  try {
    const { account } = await loadForReminders(req);
    const existing = await loadReminder(req, account);
    const data = cleanReminderInput(req.body, existing);
    const [row] = await db
      .update(medicineReminders)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(medicineReminders.id, existing.id))
      .returning();
    await remindersChanged(account.id, {
      title: "💊 Medicine schedule updated",
      body: row.isActive ? `${doseLine(row)} — ${row.times.join(", ")}` : `${row.medicineName}: reminder paused`,
    });
    res.json({ success: true, message: "Reminder saved.", data: reminderView(row) });
  } catch (e) {
    next(e);
  }
};

/** @route DELETE /api/v1/pharmacy-customers/:id/reminders/:reminderId  (the user presses Delete and confirms) */
export const deleteCustomerReminder = async (req, res, next) => {
  try {
    const { account } = await loadForReminders(req);
    const existing = await loadReminder(req, account);
    await db.delete(medicineReminders).where(eq(medicineReminders.id, existing.id));
    await remindersChanged(account.id, null);
    res.json({ success: true, message: `Reminder for ${existing.medicineName} deleted.` });
  } catch (e) {
    next(e);
  }
};

/* ---------------- customer app ---------------- */

/**
 * @desc My reminders, to set alarms on the phone
 * @route GET /api/v1/shop/reminders
 */
export const getMyReminders = async (req, res, next) => {
  try {
    const [acc] = await db.select().from(appCustomers).where(eq(appCustomers.id, req.customer.id));
    const today = dhakaNow().date;
    const rows = await listFor(req.customer.id);
    const [ph] = await db.select({ name: pharmacies.name, phone: pharmacies.phone }).from(pharmacies).where(eq(pharmacies.isMainBranch, true)).limit(1);
    res.json({
      success: true,
      data: {
        version: acc?.remindersVersion || 0,
        today,
        pharmacy: ph || null,
        reminders: rows.map((r) => reminderView(r, today)).filter((r) => r.state !== "finished" || r.endDate >= addDaysBack(today, 7)),
      },
    });
  } catch (e) {
    next(e);
  }
};
const addDaysBack = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

/**
 * @desc The phone set its alarms for list `version`, up to the date `until`
 * @route POST /api/v1/shop/reminders/synced  { version, until }
 */
export const markRemindersSynced = async (req, res, next) => {
  try {
    const version = Math.floor(Number(req.body?.version));
    const until = String(req.body?.until || "");
    if (!Number.isFinite(version) || version < 0) throw ApiError.badRequest("version is required.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw ApiError.badRequest("until must look like 2026-12-20.");
    await db
      .update(appCustomers)
      .set({ remindersSyncedVersion: version, remindersSyncedUntil: until })
      .where(eq(appCustomers.id, req.customer.id));
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
};
