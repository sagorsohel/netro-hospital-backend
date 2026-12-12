import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { appCustomers, medicineReminders, pushTokens } from "../db/schema.js";
import { ApiError } from "./ApiError.js";
import { notifyCustomer, sendPush } from "./push.js";

/**
 * Medicine reminders ("ওষুধ খাওয়ার সময়").
 * The main branch sets: medicine, dose, times of day (Dhaka time), before/after meal, from–to dates.
 * The customer's phone sets up its own alarms from this list (works offline, exact time).
 * If a phone has not picked up the latest list yet, the server sends the reminder as a push instead.
 */

export const MEALS = { before: "Before meal", after: "After meal", with: "With meal", empty: "Empty stomach" };
export const MEALS_BN = { before: "খাবারের আগে", after: "খাবারের পরে", with: "খাবারের সাথে", empty: "খালি পেটে" };

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** now in Dhaka (UTC+6): { date: "2026-12-12", hhmm: "08:00" } */
export const dhakaNow = (d = new Date()) => {
  const local = new Date(d.getTime() + 6 * 3600 * 1000).toISOString();
  return { date: local.slice(0, 10), hhmm: local.slice(11, 16) };
};

const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** "8:5" / "08:05" / "8.05" -> "08:05" */
const cleanTime = (t) => {
  const m = String(t || "").trim().match(/^(\d{1,2})[:.](\d{1,2})$/);
  if (!m) return null;
  const v = `${m[1].padStart(2, "0")}:${m[2].padStart(2, "0")}`;
  return HHMM.test(v) ? v : null;
};

/** check + tidy what the pharmacy typed. days = how many days (instead of an end date) */
export const cleanReminderInput = (body = {}, existing = null) => {
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!existing || has("medicineName")) {
    const name = String(body.medicineName || "").trim().slice(0, 255);
    if (name.length < 2) throw ApiError.badRequest("Write the medicine name.");
    out.medicineName = name;
  }
  if (has("medicineId")) out.medicineId = body.medicineId ? String(body.medicineId).slice(0, 64) : null;
  if (has("generic")) out.generic = String(body.generic || "").trim().slice(0, 255) || null;
  if (has("dose")) out.dose = String(body.dose || "").trim().slice(0, 100) || null;
  if (has("note")) out.note = String(body.note || "").trim().slice(0, 300) || null;
  if (has("meal")) {
    const meal = body.meal ? String(body.meal) : null;
    if (meal && !MEALS[meal]) throw ApiError.badRequest("Meal must be before, after, with or empty.");
    out.meal = meal;
  }
  if (!existing || has("times")) {
    const list = Array.isArray(body.times) ? body.times : [];
    const times = [...new Set(list.map(cleanTime))].filter(Boolean).sort();
    if (!times.length) throw ApiError.badRequest("Add at least one time of day (e.g. 08:00).");
    if (times.length > 8) throw ApiError.badRequest("At most 8 times in a day.");
    if (list.length !== list.filter((t) => cleanTime(t)).length) throw ApiError.badRequest("A time is not right. Use 24-hour time like 08:00 or 21:30.");
    out.times = times;
  }
  const today = dhakaNow().date;
  const start = has("startDate") ? String(body.startDate || "") : existing?.startDate || today;
  if (!YMD.test(start)) throw ApiError.badRequest("Start date must look like 2026-12-15.");
  out.startDate = start;
  let end = existing ? existing.endDate : null;
  if (has("days") && body.days !== null && body.days !== "") {
    const n = Math.floor(Number(body.days));
    if (!Number.isFinite(n) || n < 1 || n > 365) throw ApiError.badRequest("Days must be between 1 and 365.");
    end = addDays(start, n - 1);
  } else if (has("endDate")) {
    end = body.endDate ? String(body.endDate) : null;
  }
  if (end && !YMD.test(end)) throw ApiError.badRequest("End date must look like 2026-12-20.");
  if (end && end < start) throw ApiError.badRequest("End date is before the start date.");
  out.endDate = end;
  if (has("isActive")) out.isActive = Boolean(body.isActive);
  return out;
};

const dayCount = (r) => (r.endDate ? Math.round((new Date(`${r.endDate}T00:00:00Z`) - new Date(`${r.startDate}T00:00:00Z`)) / 86400000) + 1 : null);

export const reminderView = (r, today = dhakaNow().date) => ({
  id: r.id,
  medicineId: r.medicineId,
  medicineName: r.medicineName,
  generic: r.generic,
  dose: r.dose,
  times: Array.isArray(r.times) ? r.times : [],
  meal: r.meal,
  mealLabel: r.meal ? MEALS[r.meal] : null,
  mealLabelBn: r.meal ? MEALS_BN[r.meal] : null,
  note: r.note,
  startDate: r.startDate,
  endDate: r.endDate,
  days: dayCount(r),
  isActive: Boolean(r.isActive),
  // running = on today; upcoming = starts later; finished = end date passed; paused = switched off
  state: !r.isActive ? "paused" : r.startDate > today ? "upcoming" : r.endDate && r.endDate < today ? "finished" : "running",
  createdByName: r.createdByName,
  updatedAt: r.updatedAt,
});

/** the pharmacy changed a list: the phone must set its alarms again (push asks it to) */
export const remindersChanged = async (appCustomerId, message) => {
  await db
    .update(appCustomers)
    .set({ remindersVersion: sql`${appCustomers.remindersVersion} + 1`, updatedAt: new Date() })
    .where(eq(appCustomers.id, appCustomerId));
  if (message) {
    notifyCustomer(appCustomerId, {
      ...message,
      channelId: "medicine",
      data: { type: "reminders_sync", url: "/customer/reminders" },
    });
  }
};

/** one line per medicine for a notification */
export const doseLine = (r) => [r.medicineName, r.dose, r.meal ? MEALS_BN[r.meal] : null].filter(Boolean).join(" · ");

/**
 * Every minute: reminders due now for customers whose phone has NOT set up alarms
 * for the latest list (or whose alarms run out) get a push. Phones with alarms are left alone (no double ring).
 */
const sentKeys = new Set();
export const sendDueReminders = async (now = new Date()) => {
  const { date, hhmm } = dhakaNow(now);
  const key = `${date} ${hhmm}`;
  if (sentKeys.has(key)) return { sent: 0, skipped: true };
  sentKeys.add(key);
  if (sentKeys.size > 200) sentKeys.delete(sentKeys.values().next().value);

  const due = await db
    .select({ r: medicineReminders, customerId: appCustomers.id })
    .from(medicineReminders)
    .innerJoin(appCustomers, eq(appCustomers.id, medicineReminders.appCustomerId))
    .where(
      and(
        eq(medicineReminders.isActive, true),
        eq(appCustomers.isActive, true),
        sql`${medicineReminders.startDate} <= ${date}`,
        sql`(${medicineReminders.endDate} IS NULL OR ${medicineReminders.endDate} >= ${date})`,
        sql`${medicineReminders.times} @> ${JSON.stringify([hhmm])}::jsonb`,
        sql`(${appCustomers.remindersSyncedVersion} < ${appCustomers.remindersVersion}
             OR ${appCustomers.remindersSyncedUntil} IS NULL OR ${appCustomers.remindersSyncedUntil} < ${date})`
      )
    );
  if (!due.length) return { sent: 0 };

  const byCustomer = new Map();
  for (const { r, customerId } of due) byCustomer.set(customerId, [...(byCustomer.get(customerId) || []), r]);
  const tokens = await db
    .select({ token: pushTokens.token, ownerId: pushTokens.ownerId })
    .from(pushTokens)
    .where(and(eq(pushTokens.ownerType, "customer"), inArray(pushTokens.ownerId, [...byCustomer.keys()])));
  let sent = 0;
  for (const [customerId, list] of byCustomer) {
    const mine = tokens.filter((t) => t.ownerId === customerId).map((t) => t.token);
    if (!mine.length) continue;
    const r = await sendPush(mine, {
      title: `💊 ওষুধ খাওয়ার সময় · ${hhmm}`,
      body: list.map(doseLine).join("\n"),
      channelId: "medicine",
      data: { type: "medicine_time", time: hhmm, date, url: "/customer/reminders" },
    });
    sent += r.sent || 0;
  }
  return { sent };
};

let timer = null;
/** started once by server.js (set REMINDER_PUSH=off to switch it off) */
export const startReminderPushes = () => {
  if (timer || process.env.REMINDER_PUSH === "off") return;
  const tick = () =>
    sendDueReminders().catch((e) => console.warn("⚠️ Medicine reminder push failed:", e?.message || e));
  // run at the start of every minute
  const wait = 60000 - (Date.now() % 60000) + 2000;
  setTimeout(() => {
    tick();
    timer = setInterval(tick, 60000);
  }, wait);
  console.log("⏰ Medicine reminder pushes are on");
};
