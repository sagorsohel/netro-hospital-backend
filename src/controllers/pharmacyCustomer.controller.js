import { db } from "../db/index.js";
import { pharmacyCustomers, pharmacyInvoices as I, pharmacyCustomerPayments as CP } from "../db/schema.js";
import { eq, and, ilike, or, desc, asc, sql, gt } from "drizzle-orm";
import { actorStamp } from "../utils/actor.js";
import { generateId } from "../utils/generateId.js";
import { getPagination, buildPaginationMeta } from "../utils/pagination.js";
import { combineConditions } from "../utils/query.js";
import { normalizePhone, samePhone } from "../utils/phone.js";
import { appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * Helper to determine the strictly scoped pharmacy ID
 */
const resolvePharmacyId = (req) => {
  const pId = req.actor?.pharmacyId || Number(req.query.pharmacyId) || Number(req.body?.pharmacyId) || 1001;
  return Number(pId);
};

/**
 * @desc Get customers scoped strictly to this pharmacy
 * @route GET /api/v1/pharmacy-customers
 */
export const getPharmacyCustomers = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { page, limit, offset } = getPagination(req.query, 20);
    const { search, isActive } = req.query;
    const hasDue = req.query.hasDue === "true" || req.query.hasDue === true;
    const sort = ["due", "bought", "recent", "name"].includes(req.query.sort) ? req.query.sort : "newest";

    // Strict pharmacy boundary
    const conditions = [eq(pharmacyCustomers.pharmacyId, pharmacyId)];

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      // "+880 1712-34" finds 01712345678 too: compare the digits only
      let digits = search.replace(/\D/g, "");
      if (digits.startsWith("880")) digits = digits.slice(2);
      conditions.push(
        or(
          ilike(pharmacyCustomers.name, term),
          ilike(pharmacyCustomers.phone, term),
          ilike(pharmacyCustomers.customerCode, term),
          ...(digits.length >= 3 ? [sql`regexp_replace(${pharmacyCustomers.phone}, '[^0-9]', '', 'g') LIKE ${`%${digits}%`}`] : [])
        )
      );
    }

    if (isActive !== undefined) {
      conditions.push(eq(pharmacyCustomers.isActive, isActive === "true" || isActive === true));
    }

    // what each customer bought / still owes, from their invoices
    const st = db
      .select({
        customerId: sql`${I.customerId}`.as("st_customer_id"),
        invoices: sql`count(*)`.as("st_invoices"),
        bought: sql`coalesce(sum(${I.grandTotal}), 0)`.as("st_bought"),
        due: sql`coalesce(sum(greatest(${I.dueAmount}, 0)), 0)`.as("st_due"),
        lastAt: sql`max(${I.createdAt})`.as("st_last_at"),
      })
      .from(I)
      .where(sql`${I.customerId} is not null`)
      .groupBy(I.customerId)
      .as("st");

    if (hasDue) conditions.push(sql`coalesce(${st.due}, 0) > 0`);
    const where = combineConditions(conditions);

    const order =
      sort === "due"
        ? [desc(sql`coalesce(${st.due}, 0)`), asc(pharmacyCustomers.name)]
        : sort === "bought"
          ? [desc(sql`coalesce(${st.bought}, 0)`)]
          : sort === "recent"
            ? [sql`${st.lastAt} desc nulls last`]
            : sort === "name"
              ? [asc(pharmacyCustomers.name)]
              : [desc(pharmacyCustomers.createdAt)];

    const [rows, [{ total }], [sum]] = await Promise.all([
      db
        .select({
          customer: pharmacyCustomers,
          invoices: sql`coalesce(${st.invoices}, 0)`.mapWith(Number),
          bought: sql`coalesce(${st.bought}, 0)`.mapWith(Number),
          due: sql`coalesce(${st.due}, 0)`.mapWith(Number),
          lastPurchaseAt: st.lastAt,
        })
        .from(pharmacyCustomers)
        .leftJoin(st, eq(st.customerId, pharmacyCustomers.id))
        .where(where)
        .orderBy(...order)
        .limit(limit)
        .offset(offset),
      db
        .select({ total: sql`count(*)`.mapWith(Number) })
        .from(pharmacyCustomers)
        .leftJoin(st, eq(st.customerId, pharmacyCustomers.id))
        .where(where),
      db
        .select({
          customers: sql`count(*)`.mapWith(Number),
          withDue: sql`count(*) filter (where coalesce(${st.due}, 0) > 0)`.mapWith(Number),
          totalDue: sql`coalesce(sum(${st.due}), 0)`.mapWith(Number),
          totalBought: sql`coalesce(sum(${st.bought}), 0)`.mapWith(Number),
        })
        .from(pharmacyCustomers)
        .leftJoin(st, eq(st.customerId, pharmacyCustomers.id))
        .where(eq(pharmacyCustomers.pharmacyId, pharmacyId)),
    ]);

    const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r.customer,
        invoices: r.invoices,
        bought: r2(r.bought),
        due: r2(r.due),
        paid: r2(r.bought - r.due),
        lastPurchaseAt: r.lastPurchaseAt,
      })),
      pagination: buildPaginationMeta(total, page, limit),
      summary: {
        customers: sum?.customers || 0,
        withDue: sum?.withDue || 0,
        totalDue: r2(sum?.totalDue),
        totalBought: r2(sum?.totalBought),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Get single pharmacy customer by id or phone
 * @route GET /api/v1/pharmacy-customers/:id
 */
export const getPharmacyCustomerById = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [customer] = await db
      .select()
      .from(pharmacyCustomers)
      .where(
        and(
          eq(pharmacyCustomers.pharmacyId, pharmacyId),
          or(eq(pharmacyCustomers.id, id), eq(pharmacyCustomers.phone, id), eq(pharmacyCustomers.customerCode, id))
        )
      );

    if (!customer) {
      throw ApiError.notFound("Customer not found in this pharmacy.");
    }

    res.json({
      success: true,
      data: customer,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Register or retrieve existing customer scoped to this pharmacy
 * @route POST /api/v1/pharmacy-customers
 */
export const createPharmacyCustomer = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const {
      name,
      phone,
      email,
      age,
      gender = "Male",
      bloodGroup,
      address,
      refDoctor,
    } = req.body;

    if (!name || !name.trim()) {
      throw ApiError.badRequest("Customer name is required.");
    }
    if (!phone || !phone.trim()) {
      throw ApiError.badRequest("Customer phone number is required.");
    }

    const cleanPhone = normalizePhone(phone);

    // One phone number = one patient in THIS pharmacy (ignores spaces, dashes, +880)
    const [existing] = await db
      .select()
      .from(pharmacyCustomers)
      .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), samePhone(pharmacyCustomers.phone, cleanPhone)))
      .limit(1);

    if (existing) {
      // Same number already saved: give back that patient instead of making a second one
      return res.status(200).json({
        success: true,
        existing: true,
        message: `This number already belongs to ${existing.name}.`,
        data: existing,
      });
    }

    // Generate Unique Customer Code for this pharmacy
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const customerCode = `CUST-${pharmacyId}-${randomSuffix}`;
    const id = generateId("cust");

    const [created] = await db
      .insert(pharmacyCustomers)
      .values({
        id,
        pharmacyId,
        customerCode,
        name: name.trim(),
        phone: cleanPhone,
        email: email?.trim() || null,
        age: age ? parseInt(age, 10) : null,
        gender: gender || "Male",
        bloodGroup: bloodGroup || null,
        address: address?.trim() || null,
        refDoctor: refDoctor?.trim() || null,
        totalOrders: 0,
        totalSpent: "0.00",
        isActive: true,
      })
      .returning();

    res.status(201).json({
      success: true,
      message: "Customer registered successfully for this pharmacy.",
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Update pharmacy customer
 * @route PUT /api/v1/pharmacy-customers/:id
 */
export const updatePharmacyCustomer = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;
    const {
      name,
      phone,
      email,
      age,
      gender,
      bloodGroup,
      address,
      refDoctor,
      isActive,
    } = req.body;

    const [existing] = await db
      .select()
      .from(pharmacyCustomers)
      .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, id)));

    if (!existing) {
      throw ApiError.notFound("Customer not found in this pharmacy.");
    }

    const updateFields = {
      updatedAt: new Date(),
    };

    if (name !== undefined) updateFields.name = name.trim();
    if (phone !== undefined) {
      const cleanPhone = normalizePhone(phone);
      if (!cleanPhone) throw ApiError.badRequest("Phone number is required.");
      const [other] = await db
        .select({ id: pharmacyCustomers.id, name: pharmacyCustomers.name })
        .from(pharmacyCustomers)
        .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), samePhone(pharmacyCustomers.phone, cleanPhone), sql`${pharmacyCustomers.id} <> ${id}`))
        .limit(1);
      if (other) {
        throw ApiError.badRequest(`This phone number already belongs to ${other.name}. One number can only be used for one patient.`);
      }
      updateFields.phone = cleanPhone;
    }
    if (email !== undefined) updateFields.email = email ? email.trim() : null;
    if (age !== undefined) updateFields.age = age ? parseInt(age, 10) : null;
    if (gender !== undefined) updateFields.gender = gender;
    if (bloodGroup !== undefined) updateFields.bloodGroup = bloodGroup;
    if (address !== undefined) updateFields.address = address ? address.trim() : null;
    if (refDoctor !== undefined) updateFields.refDoctor = refDoctor ? refDoctor.trim() : null;
    if (isActive !== undefined) updateFields.isActive = Boolean(isActive);

    const [updated] = await db
      .update(pharmacyCustomers)
      .set(updateFields)
      .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, id)))
      .returning();

    res.json({
      success: true,
      message: "Customer profile updated successfully.",
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Delete pharmacy customer
 * @route DELETE /api/v1/pharmacy-customers/:id
 */
export const deletePharmacyCustomer = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const { id } = req.params;

    const [deleted] = await db
      .delete(pharmacyCustomers)
      .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, id)))
      .returning();

    if (!deleted) {
      throw ApiError.notFound("Customer not found in this pharmacy.");
    }

    res.json({
      success: true,
      message: "Customer deleted successfully from this pharmacy.",
    });
  } catch (error) {
    next(error);
  }
};

const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;

/** Load one customer of this pharmacy or 404 */
const findCustomer = async (pharmacyId, id) => {
  const [customer] = await db
    .select()
    .from(pharmacyCustomers)
    .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, id)));
  if (!customer) throw ApiError.notFound("Customer not found in this pharmacy.");
  return customer;
};

/**
 * @desc Everything about one customer: every purchase (what they bought), every due taken and
 *       every due settled, as one timeline with the running due balance.
 * @route GET /api/v1/pharmacy-customers/:id/history
 */
export const getCustomerHistory = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const customer = await findCustomer(pharmacyId, req.params.id);

    const [invoices, payments] = await Promise.all([
      db.select().from(I).where(eq(I.customerId, customer.id)).orderBy(asc(I.createdAt)),
      db.select().from(CP).where(and(eq(CP.customerId, customer.id), eq(CP.pharmacyId, pharmacyId))).orderBy(asc(CP.createdAt)),
    ]);

    // how much of each invoice was settled later (so we know what was paid at the counter)
    const settledLater = new Map();
    for (const p of payments) {
      for (const a of Array.isArray(p.allocations) ? p.allocations : []) {
        settledLater.set(a.invoiceId, (settledLater.get(a.invoiceId) || 0) + money(a.amount));
      }
    }

    const sales = invoices.map((inv) => {
      const total = money(inv.grandTotal);
      const recorded = inv.paidAmount !== null && inv.paidAmount !== undefined;
      const paidNow = recorded ? money(inv.paidAmount) : total;
      const later = settledLater.get(inv.id) || 0;
      const paidAtCounter = Math.max(0, r2(paidNow - later));
      return {
        id: inv.id,
        invoiceNo: inv.invoiceNo,
        createdAt: inv.createdAt,
        total: r2(total),
        discount: r2(money(inv.discountAmount)),
        paidAtCounter,
        dueTaken: r2(total - paidAtCounter),
        paid: r2(paidNow),
        due: recorded ? r2(money(inv.dueAmount)) : 0,
        dueRecorded: recorded,
        status: inv.status,
        paymentMethod: inv.paymentMethod,
        sellerName: inv.sellerName,
        items: (Array.isArray(inv.items) ? inv.items : []).map((it) => ({
          medicineId: it.medicineId || null,
          name: it.name,
          generic: it.generic || null,
          unitType: it.unitType || "piece",
          quantity: money(it.quantity),
          unitPrice: r2(money(it.unitPrice)),
          totalPrice: r2(money(it.totalPrice)),
        })),
      };
    });

    // timeline oldest → newest with running due, returned newest first
    const events = [
      ...sales.map((s) => ({ kind: "sale", at: new Date(s.createdAt).getTime(), sale: s })),
      ...payments.map((p) => ({ kind: "payment", at: new Date(p.createdAt).getTime(), payment: p })),
    ].sort((a, b) => a.at - b.at);
    let balance = 0;
    const timeline = events.map((e) => {
      if (e.kind === "sale") {
        balance = r2(balance + e.sale.dueTaken);
        return {
          type: "SALE",
          date: e.sale.createdAt,
          invoiceId: e.sale.id,
          invoiceNo: e.sale.invoiceNo,
          total: e.sale.total,
          paid: e.sale.paidAtCounter,
          dueAdded: e.sale.dueTaken,
          itemsCount: e.sale.items.length,
          sellerName: e.sale.sellerName,
          balance,
        };
      }
      const amt = money(e.payment.amount);
      balance = r2(balance - amt);
      return {
        type: "PAYMENT",
        date: e.payment.createdAt,
        paymentDate: e.payment.paymentDate,
        receiptNo: e.payment.receiptNo,
        amount: r2(amt),
        paymentMethod: e.payment.paymentMethod,
        note: e.payment.note,
        allocations: e.payment.allocations || [],
        createdByName: e.payment.createdByName,
        balance,
      };
    });

    const bought = sales.reduce((a, s) => a + s.total, 0);
    const due = sales.reduce((a, s) => a + s.due, 0);
    const settled = payments.reduce((a, p) => a + money(p.amount), 0);
    const items = new Map();
    for (const s of sales) {
      for (const it of s.items) {
        const k = it.medicineId || it.name;
        const row = items.get(k) || { medicineId: it.medicineId, name: it.name, times: 0, amount: 0 };
        row.times += 1;
        row.amount += it.totalPrice;
        items.set(k, row);
      }
    }

    res.json({
      success: true,
      data: {
        customer,
        summary: {
          invoices: sales.length,
          bought: r2(bought),
          paid: r2(bought - due),
          due: r2(due),
          dueTakenTotal: r2(sales.reduce((a, s) => a + s.dueTaken, 0)),
          settledTotal: r2(settled),
          payments: payments.length,
          firstPurchaseAt: sales[0]?.createdAt || null,
          lastPurchaseAt: sales[sales.length - 1]?.createdAt || null,
          unrecordedDueInvoices: sales.filter((s) => !s.dueRecorded).length,
        },
        sales: [...sales].reverse(),
        payments: [...payments].reverse(),
        timeline: timeline.reverse(),
        favourites: [...items.values()].sort((a, b) => b.times - a.times).slice(0, 8).map((x) => ({ ...x, amount: r2(x.amount) })),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Settle (part of) a customer's due. The money goes to the oldest unpaid invoices first,
 *       or only to one invoice when invoiceId is given.
 * @route POST /api/v1/pharmacy-customers/:id/payments  { amount, paymentMethod?, note?, paymentDate?, invoiceId? }
 */
export const settleCustomerDue = async (req, res, next) => {
  try {
    const pharmacyId = resolvePharmacyId(req);
    const customer = await findCustomer(pharmacyId, req.params.id);
    const amount = r2(money(req.body?.amount));
    if (!(amount > 0)) throw ApiError.badRequest("Enter an amount more than 0.");
    const paymentDate = String(req.body?.paymentDate || "").trim();
    if (paymentDate && !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) throw ApiError.badRequest("Payment date must be YYYY-MM-DD.");
    const paymentMethod = String(req.body?.paymentMethod || "Cash").slice(0, 50);
    const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
    const invoiceId = req.body?.invoiceId ? String(req.body.invoiceId) : null;
    const stamp = await actorStamp(req);

    const result = await db.transaction(async (tx) => {
      const conds = [eq(I.customerId, customer.id), gt(I.dueAmount, "0")];
      if (invoiceId) conds.push(eq(I.id, invoiceId));
      const open = await tx.select().from(I).where(and(...conds)).orderBy(asc(I.createdAt));
      const totalDue = r2(open.reduce((a, i) => a + money(i.dueAmount), 0));
      if (totalDue <= 0) throw ApiError.badRequest(invoiceId ? "This invoice has no due." : "This customer has no due to settle.");
      if (amount > totalDue + 0.001) throw ApiError.badRequest(`Amount is more than the due (৳${totalDue.toFixed(2)}).`);

      let left = amount;
      const allocations = [];
      for (const inv of open) {
        if (left <= 0) break;
        const take = r2(Math.min(left, money(inv.dueAmount)));
        const newDue = r2(money(inv.dueAmount) - take);
        await tx
          .update(I)
          .set({
            paidAmount: r2(money(inv.paidAmount) + take).toFixed(2),
            dueAmount: newDue.toFixed(2),
            status: newDue <= 0 ? "Paid" : "Partial",
          })
          .where(eq(I.id, inv.id));
        allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoiceNo, amount: take, dueBefore: r2(money(inv.dueAmount)), dueAfter: newDue });
        left = r2(left - take);
      }

      const today = paymentDate || new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10);
      const [payment] = await tx
        .insert(CP)
        .values({
          id: generateId("cpay"),
          pharmacyId,
          customerId: customer.id,
          receiptNo: `CPAY-${today.replace(/-/g, "")}-${Math.floor(1000 + Math.random() * 9000)}`,
          paymentDate: today,
          amount: amount.toFixed(2),
          paymentMethod,
          note,
          allocations,
          ...stamp,
        })
        .returning();
      return { payment, dueLeft: r2(totalDue - amount) };
    });

    res.status(201).json({
      success: true,
      message: `৳${amount.toFixed(2)} received from ${customer.name}.`,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};


// ---------------------------------------------------------------------------
// App membership: a member can log in to the Netro Pharmacy app with this phone
// ---------------------------------------------------------------------------

const loadOwnCustomer = async (req) => {
  const pharmacyId = resolvePharmacyId(req);
  const [customer] = await db
    .select()
    .from(pharmacyCustomers)
    .where(and(eq(pharmacyCustomers.pharmacyId, pharmacyId), eq(pharmacyCustomers.id, String(req.params.id))));
  if (!customer) throw ApiError.notFound("Customer not found in this pharmacy.");
  return { pharmacyId, customer };
};

const findAppAccount = async (phone) => {
  const [acc] = await db.select().from(appCustomers).where(samePhone(appCustomers.phone, phone)).limit(1);
  return acc || null;
};

const membershipView = (customer, acc) => ({
  customerId: customer.id,
  appMember: Boolean(acc?.isActive),
  memberCode: acc?.memberCode || customer.customerCode || null,
  passwordSet: Boolean(acc?.password),
  memberSince: customer.memberSince || acc?.createdAt || null,
  lastLoginAt: acc?.lastLoginAt || null,
});

/**
 * @desc See a customer's app membership
 * @route GET /api/v1/pharmacy-customers/:id/membership
 */
export const getMembership = async (req, res, next) => {
  try {
    const { customer } = await loadOwnCustomer(req);
    const acc = await findAppAccount(customer.phone);
    res.json({ success: true, data: membershipView(customer, acc) });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Give app membership. The customer then opens the app, enters this phone and
 *       the Member ID, sets a password and logs in.
 * @route POST /api/v1/pharmacy-customers/:id/membership
 */
export const giveMembership = async (req, res, next) => {
  try {
    const { pharmacyId, customer } = await loadOwnCustomer(req);
    const phone = normalizePhone(customer.phone);
    if (!phone || phone.replace(/\D/g, "").length < 10 || phone === "01700000000") {
      throw ApiError.badRequest("This customer needs a real phone number before getting app membership.");
    }

    // Member ID = the customer code (made now if this customer has none)
    let memberCode = customer.customerCode;
    if (!memberCode) {
      memberCode = `CUST-${pharmacyId}-${Math.floor(1000 + Math.random() * 9000)}`;
      await db.update(pharmacyCustomers).set({ customerCode: memberCode }).where(eq(pharmacyCustomers.id, customer.id));
    }

    const now = new Date();
    let acc = await findAppAccount(phone);
    if (acc) {
      // same phone already had an app account: switch it on again (keeps its password and Member ID)
      [acc] = await db
        .update(appCustomers)
        .set({ isActive: true, name: customer.name, pharmacyId, pharmacyCustomerId: customer.id, updatedAt: now })
        .where(eq(appCustomers.id, acc.id))
        .returning();
    } else {
      [acc] = await db
        .insert(appCustomers)
        .values({
          id: generateId("acu"),
          phone,
          name: customer.name,
          memberCode,
          address: customer.address || null,
          pharmacyId,
          pharmacyCustomerId: customer.id,
          isActive: true,
        })
        .returning();
    }
    const [updated] = await db
      .update(pharmacyCustomers)
      .set({ appMember: true, memberSince: customer.memberSince || now, updatedAt: now })
      .where(eq(pharmacyCustomers.id, customer.id))
      .returning();

    res.json({
      success: true,
      message: acc.password
        ? `${customer.name} is an app member again and can log in with ${phone}.`
        : `${customer.name} is now an app member. In the app they enter ${phone} and Member ID ${acc.memberCode}, set a password, then log in.`,
      data: membershipView(updated, acc),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Remove app membership (they can no longer log in; orders and history stay)
 * @route DELETE /api/v1/pharmacy-customers/:id/membership
 */
export const removeMembership = async (req, res, next) => {
  try {
    const { customer } = await loadOwnCustomer(req);
    const acc = await findAppAccount(customer.phone);
    if (acc) await db.update(appCustomers).set({ isActive: false, updatedAt: new Date() }).where(eq(appCustomers.id, acc.id));
    const [updated] = await db
      .update(pharmacyCustomers)
      .set({ appMember: false, updatedAt: new Date() })
      .where(eq(pharmacyCustomers.id, customer.id))
      .returning();
    res.json({ success: true, message: `${customer.name} can no longer log in to the app.`, data: membershipView(updated, acc && { ...acc, isActive: false }) });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Customer forgot the app password: clear it so they can set a new one with their Member ID
 * @route POST /api/v1/pharmacy-customers/:id/membership/reset-password
 */
export const resetMemberPassword = async (req, res, next) => {
  try {
    const { customer } = await loadOwnCustomer(req);
    const acc = await findAppAccount(customer.phone);
    if (!acc || !acc.isActive) throw ApiError.badRequest("This customer does not have app membership.");
    const [updated] = await db
      .update(appCustomers)
      .set({ password: null, updatedAt: new Date() })
      .where(eq(appCustomers.id, acc.id))
      .returning();
    res.json({
      success: true,
      message: `Password cleared. ${customer.name} can set a new one in the app with Member ID ${updated.memberCode}.`,
      data: membershipView(customer, updated),
    });
  } catch (error) {
    next(error);
  }
};
