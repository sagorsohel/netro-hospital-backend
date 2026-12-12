import { db } from "../db/index.js";
import {
  pharmacyInvoices,
  medicines,
  pharmacyExpenses,
  pharmacySupplierPurchases,
  pharmacySuppliers,
  pharmacyUsers,
  pharmacyCustomers,
} from "../db/schema.js";
import { and, asc, desc, eq, gte, lt, inArray, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { dateRangeConditions } from "../utils/dateRange.js";
import { loadCostResolver, lineCost as costOfLine, piecesOf } from "../utils/cost.js";

const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;
/** a delivered order from the customer app (older ones are known by their payment text) */
const isAppSale = (inv) => inv.source === "app" || /^online order/i.test(String(inv.paymentMethod || ""));
const resolvePharmacyId = (req) => Number(req.actor?.pharmacyId || Number(req.query?.pharmacyId) || 1001);

/** Per-medicine totals → rows with average buy / sell price per piece */
const productRows = (map) =>
  [...map.values()]
    .map((p) => ({
      medicineId: p.medicineId,
      name: p.name,
      generic: p.generic,
      unit: p.unit,
      pieces: p.pieces,
      buyPrice: p.pieces ? r2(p.cost / p.pieces) : 0, // avg buying price per piece
      sellPrice: p.pieces ? r2(p.revenue / p.pieces) : 0, // avg selling price per piece (after discounts)
      revenue: r2(p.revenue),
      cost: r2(p.cost),
      profit: r2(p.revenue - p.cost),
      estimated: p.estimated,
    }))
    .sort((a, b) => b.revenue - a.revenue);

const sellerRows = (map) =>
  [...map.values()]
    .map((x) => ({ ...x, revenue: r2(x.revenue), cost: r2(x.cost), profit: r2(x.revenue - x.cost) }))
    .sort((a, b) => b.revenue - a.revenue);

/**
 * @desc Profit & loss: sales − buying cost of what was sold − expenses, per day (or month),
 *       with a medicine-by-medicine breakdown for every period.
 * @route GET /api/pharmacy-reports/profit-loss?from=ISO&to=ISO&tzOffset=-360&groupBy=day|month
 *   from / to  : the browser's local day boundaries (to is exclusive)
 *   tzOffset   : Date.getTimezoneOffset() of the browser, used to group by the user's local date
 */
export const getProfitLoss = async (req, res, next) => {
  try {
    const groupBy = req.query.groupBy === "month" ? "month" : "day";
    const tzOffset = Number(req.query.tzOffset ?? -360); // default Dhaka (UTC+6)
    if (!Number.isFinite(tzOffset) || Math.abs(tzOffset) > 14 * 60) throw ApiError.badRequest("Invalid tzOffset.");
    const pharmacyId = resolvePharmacyId(req);

    const toLocal = (date) => new Date(new Date(date).getTime() - tzOffset * 60000).toISOString();
    const periodOf = (localIso) => (groupBy === "month" ? localIso.slice(0, 7) : localIso.slice(0, 10));

    // ---- sales
    const conditions = dateRangeConditions(req.query, pharmacyInvoices.createdAt);
    const invoices = await db
      .select({
        id: pharmacyInvoices.id,
        invoiceNo: pharmacyInvoices.invoiceNo,
        grandTotal: pharmacyInvoices.grandTotal,
        subtotal: pharmacyInvoices.subtotal,
        discountAmount: pharmacyInvoices.discountAmount,
        items: pharmacyInvoices.items,
        sellerId: pharmacyInvoices.sellerId,
        sellerName: pharmacyInvoices.sellerName,
        source: pharmacyInvoices.source,
        deliveryCharge: pharmacyInvoices.deliveryCharge,
        paymentMethod: pharmacyInvoices.paymentMethod,
        createdAt: pharmacyInvoices.createdAt,
      })
      .from(pharmacyInvoices)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(pharmacyInvoices.createdAt));

    // ---- expenses (stored as the pharmacy's local date)
    const expConds = [eq(pharmacyExpenses.pharmacyId, pharmacyId)];
    if (req.query.from) expConds.push(gte(pharmacyExpenses.expenseDate, toLocal(req.query.from).slice(0, 10)));
    if (req.query.to) expConds.push(lt(pharmacyExpenses.expenseDate, toLocal(req.query.to).slice(0, 10)));
    const expenses = await db
      .select()
      .from(pharmacyExpenses)
      .where(and(...expConds))
      .orderBy(asc(pharmacyExpenses.expenseDate));

    // current prices & units — prices only used for old sales saved before costs were recorded
    const ids = new Set();
    for (const inv of invoices) for (const it of Array.isArray(inv.items) ? inv.items : []) if (it?.medicineId) ids.add(it.medicineId);
    const resolver = await loadCostResolver([...ids]);
    const medById = { get: (id) => resolver.med(id) };

    const periods = new Map();
    const period = (key) => {
      if (!periods.has(key)) {
        periods.set(key, { date: key, invoices: 0, gross: 0, discount: 0, revenue: 0, cost: 0, expenses: 0, appRevenue: 0, appInvoices: 0, delivery: 0, products: new Map(), expenseList: [], sellers: new Map() });
      }
      return periods.get(key);
    };
    const allProducts = new Map();
    const allSellers = new Map();
    const addSeller = (map, inv, revenue, cost) => {
      const key = inv.sellerId || inv.sellerName || "unknown";
      const sel = map.get(key) || { sellerId: inv.sellerId || null, name: inv.sellerName || "Not recorded", invoices: 0, revenue: 0, cost: 0 };
      sel.invoices += 1;
      sel.revenue += revenue;
      sel.cost += cost;
      map.set(key, sel);
    };
    let estimatedLines = 0;
    let unknownCostLines = 0;
    let totalLines = 0;

    const addProduct = (map, key, base, pieces, revenue, cost, estimated) => {
      const p = map.get(key) || { ...base, pieces: 0, revenue: 0, cost: 0, estimated: false };
      p.pieces += pieces;
      p.revenue += revenue;
      p.cost += cost;
      p.estimated = p.estimated || estimated;
      map.set(key, p);
    };

    for (const inv of invoices) {
      const row = period(periodOf(toLocal(inv.createdAt)));
      const items = Array.isArray(inv.items) ? inv.items : [];
      const revenue = money(inv.grandTotal);
      const delivery = money(inv.deliveryCharge);
      const lineTotal = items.reduce((a, it) => a + money(it.totalPrice), 0);
      // bill discount shared across lines by value (delivery charge is not medicine money)
      const share = lineTotal > 0 ? Math.max(0, revenue - delivery) / lineTotal : 0;
      if (isAppSale(inv)) {
        row.appRevenue += revenue;
        row.appInvoices += 1;
      }
      row.delivery += delivery;

      for (const it of items) {
        totalLines += 1;
        const med = medById.get(it.medicineId);
        const pieces = piecesOf(it);
        const lc = costOfLine(it, resolver);
        const estimated = lc.estimated;
        const lineCost = lc.cost;
        if (estimated) estimatedLines += 1;
        if (lc.unknown) unknownCostLines += 1;
        const lineRevenue = money(it.totalPrice) * share;
        row.cost += lineCost;

        const key = it.medicineId || it.name || "unknown";
        const base = {
          medicineId: it.medicineId || null,
          name: it.name || med?.name || "Unknown",
          generic: it.generic || med?.generic || null,
          unit: med?.smallestUnit || "pcs",
        };
        addProduct(row.products, key, base, pieces, lineRevenue, lineCost, estimated);
        addProduct(allProducts, key, base, pieces, lineRevenue, lineCost, estimated);
      }

      const invoiceCost = items.reduce((a, it) => a + costOfLine(it, resolver).cost, 0);
      addSeller(row.sellers, inv, revenue, invoiceCost);
      addSeller(allSellers, inv, revenue, invoiceCost);

      row.invoices += 1;
      row.gross += money(inv.subtotal);
      row.discount += money(inv.discountAmount);
      row.revenue += revenue;
    }

    for (const e of expenses) {
      const row = period(groupBy === "month" ? e.expenseDate.slice(0, 7) : e.expenseDate);
      row.expenses += money(e.amount);
      row.expenseList.push({
        id: e.id,
        date: e.expenseDate,
        category: e.category,
        title: e.title,
        amount: r2(money(e.amount)),
        documents: Array.isArray(e.documents) ? e.documents : [],
      });
    }

    const history = [...periods.values()]
      .map((p) => {
        const grossProfit = p.revenue - p.cost;
        const net = grossProfit - p.expenses;
        return {
          date: p.date,
          invoices: p.invoices,
          gross: r2(p.gross),
          discount: r2(p.discount),
          revenue: r2(p.revenue),
          appRevenue: r2(p.appRevenue),
          appInvoices: p.appInvoices,
          counterRevenue: r2(p.revenue - p.appRevenue),
          deliveryIncome: r2(p.delivery),
          cost: r2(p.cost),
          grossProfit: r2(grossProfit),
          expenses: r2(p.expenses),
          profit: r2(net), // net profit (after expenses)
          margin: p.revenue > 0 ? r2((net / p.revenue) * 100) : 0,
          items: productRows(p.products),
          expenseList: p.expenseList,
          sellers: sellerRows(p.sellers),
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date)); // newest first

    const sum = (k) => history.reduce((a, h) => a + h[k], 0);
    const revenue = sum("revenue");
    const cost = sum("cost");
    const expenseTotal = sum("expenses");
    const net = revenue - cost - expenseTotal;
    const products = productRows(allProducts);

    const byCategory = new Map();
    for (const e of expenses) byCategory.set(e.category, (byCategory.get(e.category) || 0) + money(e.amount));

    const lite = (h) => (h ? { date: h.date, profit: h.profit } : null);
    res.json({
      success: true,
      data: {
        groupBy,
        summary: {
          invoices: invoices.length,
          gross: r2(sum("gross")),
          discount: r2(sum("discount")),
          revenue: r2(revenue),
          appRevenue: r2(sum("appRevenue")),
          appInvoices: sum("appInvoices"),
          counterRevenue: r2(revenue - sum("appRevenue")),
          deliveryIncome: r2(sum("deliveryIncome")),
          cost: r2(cost),
          grossProfit: r2(revenue - cost),
          expenses: r2(expenseTotal),
          expenseCount: expenses.length,
          expenseByCategory: [...byCategory.entries()].map(([category, total]) => ({ category, total: r2(total) })).sort((a, b) => b.total - a.total),
          profit: r2(net),
          margin: revenue > 0 ? r2((net / revenue) * 100) : 0,
          piecesSold: products.reduce((a, p) => a + p.pieces, 0),
          profitPeriods: history.filter((h) => h.profit > 0).length,
          lossPeriods: history.filter((h) => h.profit < 0).length,
          bestPeriod: lite(history.reduce((b, h) => (!b || h.profit > b.profit ? h : b), null)),
          worstPeriod: lite(history.reduce((w, h) => (!w || h.profit < w.profit ? h : w), null)),
          estimatedLines,
          unknownCostLines,
          totalLines,
        },
        history,
        products, // every medicine sold in the range
        sellers: sellerRows(allSellers),
        topProducts: [...products].sort((a, b) => b.profit - a.profit).filter((p) => p.profit > 0).slice(0, 8),
        lossProducts: products.filter((p) => p.profit < 0).sort((a, b) => a.profit - b.profit).slice(0, 8),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc Dashboard overview — ALL-TIME totals: sales, purchases, cost, expenses, profit,
 *       supplier due, stock value, plus last-12-month trend, seller ranking and recent activity.
 * @route GET /api/pharmacy-reports/overview?tzOffset=-360
 */
export const getOverview = async (req, res, next) => {
  try {
    const tzOffset = Number(req.query.tzOffset ?? -360);
    if (!Number.isFinite(tzOffset) || Math.abs(tzOffset) > 14 * 60) throw ApiError.badRequest("Invalid tzOffset.");
    const pharmacyId = resolvePharmacyId(req);
    const toLocal = (date) => new Date(new Date(date).getTime() - tzOffset * 60000).toISOString();
    const todayKey = toLocal(new Date()).slice(0, 10);

    const [invoices, resolver, purchaseTotals, expenseTotals, expenseByMonth, recentPurchases, counts, expenseByCategory] = await Promise.all([
      db
        .select({
          id: pharmacyInvoices.id,
          invoiceNo: pharmacyInvoices.invoiceNo,
          customerName: pharmacyInvoices.customerName,
          grandTotal: pharmacyInvoices.grandTotal,
          subtotal: pharmacyInvoices.subtotal,
          discountAmount: pharmacyInvoices.discountAmount,
          dueAmount: pharmacyInvoices.dueAmount,
          paymentMethod: pharmacyInvoices.paymentMethod,
          status: pharmacyInvoices.status,
          items: pharmacyInvoices.items,
          sellerId: pharmacyInvoices.sellerId,
          sellerName: pharmacyInvoices.sellerName,
          source: pharmacyInvoices.source,
          deliveryCharge: pharmacyInvoices.deliveryCharge,
          createdAt: pharmacyInvoices.createdAt,
        })
        .from(pharmacyInvoices)
        .orderBy(asc(pharmacyInvoices.createdAt)),
      loadCostResolver(),
      db
        .select({
          count: sql`count(*)`.mapWith(Number),
          total: sql`coalesce(sum(${pharmacySupplierPurchases.totalAmount}), 0)`.mapWith(Number),
          paid: sql`coalesce(sum(${pharmacySupplierPurchases.paidAmount}), 0)`.mapWith(Number),
          due: sql`coalesce(sum(${pharmacySupplierPurchases.dueAmount}), 0)`.mapWith(Number),
        })
        .from(pharmacySupplierPurchases)
        .where(eq(pharmacySupplierPurchases.pharmacyId, pharmacyId)),
      db
        .select({ count: sql`count(*)`.mapWith(Number), total: sql`coalesce(sum(${pharmacyExpenses.amount}), 0)`.mapWith(Number) })
        .from(pharmacyExpenses)
        .where(eq(pharmacyExpenses.pharmacyId, pharmacyId)),
      db
        .select({ month: sql`substring(${pharmacyExpenses.expenseDate}, 1, 7)`, total: sql`coalesce(sum(${pharmacyExpenses.amount}), 0)`.mapWith(Number) })
        .from(pharmacyExpenses)
        .where(eq(pharmacyExpenses.pharmacyId, pharmacyId))
        .groupBy(sql`substring(${pharmacyExpenses.expenseDate}, 1, 7)`),
      db
        .select({
          id: pharmacySupplierPurchases.id,
          medicineId: pharmacySupplierPurchases.medicineId,
          medicineName: pharmacySupplierPurchases.medicineName,
          purchaseDate: pharmacySupplierPurchases.purchaseDate,
          totalAmount: pharmacySupplierPurchases.totalAmount,
          dueAmount: pharmacySupplierPurchases.dueAmount,
          createdByName: pharmacySupplierPurchases.createdByName,
          supplierId: pharmacySupplierPurchases.supplierId,
          supplierName: pharmacySuppliers.companyName,
        })
        .from(pharmacySupplierPurchases)
        .leftJoin(pharmacySuppliers, eq(pharmacySupplierPurchases.supplierId, pharmacySuppliers.id))
        .where(eq(pharmacySupplierPurchases.pharmacyId, pharmacyId))
        .orderBy(desc(pharmacySupplierPurchases.createdAt))
        .limit(6),
      Promise.all([
        db.select({ n: sql`count(*)`.mapWith(Number) }).from(pharmacySuppliers).where(eq(pharmacySuppliers.pharmacyId, pharmacyId)),
        db
          .select({ n: sql`count(*)`.mapWith(Number) })
          .from(pharmacyUsers)
          .where(and(eq(pharmacyUsers.pharmacyId, pharmacyId), eq(pharmacyUsers.isActive, true))),
        db.select({ n: sql`count(*)`.mapWith(Number) }).from(pharmacyCustomers).where(eq(pharmacyCustomers.pharmacyId, pharmacyId)),
      ]),
      db
        .select({ category: pharmacyExpenses.category, total: sql`coalesce(sum(${pharmacyExpenses.amount}), 0)`.mapWith(Number) })
        .from(pharmacyExpenses)
        .where(eq(pharmacyExpenses.pharmacyId, pharmacyId))
        .groupBy(pharmacyExpenses.category)
        .orderBy(desc(sql`sum(${pharmacyExpenses.amount})`)),
    ]);

    const meds = resolver.medicines;
    const medById = new Map(meds.map((m) => [m.id, m]));
    let unknownCostLines = 0;
    let customerDue = 0;

    // ---- sales, cost, sellers, top medicines, monthly trend
    let revenue = 0;
    let gross = 0;
    let discount = 0;
    let cost = 0;
    let piecesSold = 0;
    let todayRevenue = 0;
    let todayInvoices = 0;
    let todayCost = 0;
    // counter vs customer-app sales
    let appRevenue = 0;
    let appInvoices = 0;
    let deliveryIncome = 0;
    let todayApp = 0;
    let todayAppInvoices = 0;
    const sellers = new Map();
    const products = new Map();
    const months = new Map();
    const days = new Map(); // last 30 days
    const payMethods = new Map();
    const missingCost = new Map(); // medicines sold with no buying price anywhere

    for (const inv of invoices) {
      const items = Array.isArray(inv.items) ? inv.items : [];
      const rev = money(inv.grandTotal);
      const delivery = money(inv.deliveryCharge);
      const fromApp = isAppSale(inv);
      const lineTotal = items.reduce((a, it) => a + money(it.totalPrice), 0);
      const share = lineTotal > 0 ? Math.max(0, rev - delivery) / lineTotal : 0;
      let invCost = 0;
      for (const it of items) {
        const pieces = piecesOf(it);
        const lc = costOfLine(it, resolver);
        const c = lc.cost;
        if (lc.unknown) {
          unknownCostLines += 1;
          const mk = it.medicineId || it.name;
          const mc = missingCost.get(mk) || { medicineId: it.medicineId || null, name: it.name || medById.get(it.medicineId)?.name || "Unknown", lines: 0 };
          mc.lines += 1;
          missingCost.set(mk, mc);
        }
        invCost += c;
        piecesSold += pieces;
        const key = it.medicineId || it.name || "unknown";
        const p = products.get(key) || { medicineId: it.medicineId || null, name: it.name || medById.get(it.medicineId)?.name || "Unknown", pieces: 0, revenue: 0, cost: 0 };
        p.pieces += pieces;
        p.revenue += money(it.totalPrice) * share;
        p.cost += c;
        products.set(key, p);
      }
      revenue += rev;
      customerDue += Math.max(0, money(inv.dueAmount));
      gross += money(inv.subtotal);
      discount += money(inv.discountAmount);
      cost += invCost;

      const local = toLocal(inv.createdAt);
      deliveryIncome += delivery;
      if (fromApp) {
        appRevenue += rev;
        appInvoices += 1;
      }
      if (local.slice(0, 10) === todayKey) {
        todayRevenue += rev;
        todayCost += invCost;
        todayInvoices += 1;
        if (fromApp) {
          todayApp += rev;
          todayAppInvoices += 1;
        }
      }
      const m = months.get(local.slice(0, 7)) || { month: local.slice(0, 7), revenue: 0, cost: 0, expenses: 0, invoices: 0 };
      m.revenue += rev;
      m.cost += invCost;
      m.invoices += 1;
      months.set(m.month, m);

      const sk = inv.sellerId || inv.sellerName || "unknown";
      const sel = sellers.get(sk) || { sellerId: inv.sellerId || null, name: inv.sellerName || "Not recorded", invoices: 0, revenue: 0, cost: 0 };
      sel.invoices += 1;
      sel.revenue += rev;
      sel.cost += invCost;
      sellers.set(sk, sel);

      const dk = local.slice(0, 10);
      const d = days.get(dk) || { date: dk, revenue: 0, cost: 0, invoices: 0 };
      d.revenue += rev;
      d.cost += invCost;
      d.invoices += 1;
      days.set(dk, d);

      const pm = inv.paymentMethod || "Not recorded";
      const pmRow = payMethods.get(pm) || { method: pm, invoices: 0, total: 0 };
      pmRow.invoices += 1;
      pmRow.total += rev;
      payMethods.set(pm, pmRow);
    }
    for (const e of expenseByMonth) {
      const m = months.get(e.month) || { month: e.month, revenue: 0, cost: 0, expenses: 0, invoices: 0 };
      m.expenses += e.total;
      months.set(e.month, m);
    }

    // last 12 months, oldest first, empty months included
    const now = new Date(toLocal(new Date()));
    const trend = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const key = d.toISOString().slice(0, 7);
      const m = months.get(key) || { month: key, revenue: 0, cost: 0, expenses: 0, invoices: 0 };
      trend.push({
        month: key,
        invoices: m.invoices,
        revenue: r2(m.revenue),
        cost: r2(m.cost),
        expenses: r2(m.expenses),
        profit: r2(m.revenue - m.cost - m.expenses),
      });
    }

    // ---- stock
    const todayYmd = todayKey;
    const soon = new Date(`${todayYmd}T00:00:00Z`);
    soon.setUTCDate(soon.getUTCDate() + 90);
    const soonYmd = soon.toISOString().slice(0, 10);
    let stockCost = 0;
    let stockSell = 0;
    let stockPieces = 0;
    let lowStock = 0;
    let expiringSoon = 0;
    let expired = 0;
    let outOfStock = 0;
    const stockCats = new Map();
    for (const m of meds) {
      const pcs = money(m.totalPieces);
      const cat = m.category || "Other";
      const sc = stockCats.get(cat) || { category: cat, medicines: 0, value: 0 };
      sc.medicines += 1;
      sc.value += pcs * resolver.costOf(m.id);
      stockCats.set(cat, sc);
      stockPieces += pcs;
      stockCost += pcs * resolver.costOf(m.id);
      stockSell += pcs * money(m.unitSellingPrice);
      if (pcs <= 0) outOfStock += 1;
      else if (pcs <= money(m.minThresholdPieces)) lowStock += 1;
      const exp = String(m.expiryDate || "").slice(0, 10);
      if (pcs > 0 && /^\d{4}-\d{2}-\d{2}$/.test(exp)) {
        if (exp < todayYmd) expired += 1;
        else if (exp <= soonYmd) expiringSoon += 1;
      }
    }

    const expensesTotal = expenseTotals[0]?.total || 0;
    const p = purchaseTotals[0] || { count: 0, total: 0, paid: 0, due: 0 };
    const grossProfit = revenue - cost;
    const netProfit = grossProfit - expensesTotal;

    res.json({
      success: true,
      data: {
        totals: {
          sales: r2(revenue),
          salesBeforeDiscount: r2(gross),
          discount: r2(discount),
          invoices: invoices.length,
          piecesSold,
          cost: r2(cost),
          grossProfit: r2(grossProfit),
          expenses: r2(expensesTotal),
          expenseCount: expenseTotals[0]?.count || 0,
          netProfit: r2(netProfit),
          margin: revenue > 0 ? r2((netProfit / revenue) * 100) : 0,
          customerDue: r2(customerDue),
          unknownCostLines,
          // money view: what came in vs what went out (stock still on the shelf is not lost money)
          cashIn: r2(revenue - customerDue),
          cashOut: r2(p.paid + expensesTotal),
          cashBalance: r2(revenue - customerDue - p.paid - expensesTotal),
          purchases: r2(p.total),
          purchaseEntries: p.count,
          paidToSuppliers: r2(p.paid),
          supplierDue: r2(p.due),
        },
        today: {
          sales: r2(todayRevenue),
          invoices: todayInvoices,
          grossProfit: r2(todayRevenue - todayCost),
          counterSales: r2(todayRevenue - todayApp),
          counterInvoices: todayInvoices - todayAppInvoices,
          appSales: r2(todayApp),
          appInvoices: todayAppInvoices,
        },
        channels: {
          counter: { sales: r2(revenue - appRevenue), invoices: invoices.length - appInvoices },
          app: { sales: r2(appRevenue), invoices: appInvoices, deliveryIncome: r2(deliveryIncome) },
        },
        stock: {
          medicines: meds.length,
          pieces: stockPieces,
          valueAtCost: r2(stockCost),
          valueAtSale: r2(stockSell),
          lowStock,
          outOfStock,
          expiringSoon,
          expired,
        },
        counts: { suppliers: counts[0][0]?.n || 0, staff: counts[1][0]?.n || 0, customers: counts[2][0]?.n || 0 },
        trend,
        daily: (() => {
          const out = [];
          const base = new Date(`${todayKey}T00:00:00Z`);
          for (let i = 29; i >= 0; i--) {
            const k = new Date(base.getTime() - i * 86400000).toISOString().slice(0, 10);
            const d = days.get(k) || { revenue: 0, cost: 0, invoices: 0 };
            out.push({ date: k, invoices: d.invoices, revenue: r2(d.revenue), grossProfit: r2(d.revenue - d.cost) });
          }
          return out;
        })(),
        paymentMethods: [...payMethods.values()].map((x) => ({ ...x, total: r2(x.total) })).sort((a, b) => b.total - a.total),
        expenseByCategory: expenseByCategory.map((x) => ({ category: x.category, total: r2(x.total) })),
        stockByCategory: [...stockCats.values()].map((x) => ({ ...x, value: r2(x.value) })).sort((a, b) => b.value - a.value),
        missingCostMedicines: [...missingCost.values()].sort((a, b) => b.lines - a.lines).slice(0, 10),
        sellers: sellerRows(sellers),
        topMedicines: [...products.values()]
          .map((x) => ({ ...x, revenue: r2(x.revenue), cost: r2(x.cost), profit: r2(x.revenue - x.cost) }))
          .sort((a, b) => b.revenue - a.revenue)
          .slice(0, 6),
        recentSales: [...invoices]
          .slice(-6)
          .reverse()
          .map((i) => ({
            id: i.id,
            invoiceNo: i.invoiceNo,
            customerName: i.customerName,
            grandTotal: r2(money(i.grandTotal)),
            status: i.status,
            source: isAppSale(i) ? "app" : "pos",
            sellerName: i.sellerName,
            createdAt: i.createdAt,
          })),
        recentPurchases: recentPurchases.map((x) => ({ ...x, totalAmount: r2(money(x.totalAmount)), dueAmount: r2(money(x.dueAmount)) })),
      },
    });
  } catch (error) {
    next(error);
  }
};
