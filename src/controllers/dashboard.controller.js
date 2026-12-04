import { sql } from "drizzle-orm";
import { db } from "../db/index.js";

/**
 * Hospital dashboard: every total the admin home page needs, from the real tables.
 * Days are counted in Bangladesh time (Asia/Dhaka).
 */

const TZ = "Asia/Dhaka";
const rowsOf = (r) => r?.rows || r || [];
const n = (v) => Number(v) || 0;
const one = async (q) => rowsOf(await db.execute(q))[0] || {};
const many = async (q) => rowsOf(await db.execute(q));

// timestamp columns are stored in UTC → Dhaka calendar day
const dhakaDay = (col) => sql.raw(`to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD')`);
const dhakaMonth = (col) => sql.raw(`to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM')`);

const ymd = (d) => d.toLocaleDateString("en-CA", { timeZone: TZ }); // YYYY-MM-DD in Dhaka
const lastDays = (count) => {
  const out = [];
  const now = Date.now();
  for (let i = count - 1; i >= 0; i--) out.push(ymd(new Date(now - i * 86400000)));
  return out;
};
const lastMonths = (count) => {
  const [y, m] = ymd(new Date()).split("-").map(Number);
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
};

/**
 * @desc Hospital dashboard totals, trends and recent activity
 * @route GET /api/v1/dashboard
 * @access Private (hospital staff)
 */
export const getHospitalDashboard = async (req, res, next) => {
  try {
    const today = ymd(new Date());
    const month = today.slice(0, 7);
    const days = lastDays(30);
    const months = lastMonths(12);
    const since30 = days[0];
    const since12 = `${months[0]}-01`;

    const [
      patients,
      doctors,
      departments,
      staffRow,
      beds,
      equipmentRow,
      diag,
      adm,
      exp,
      share,
      pharm,
      diagDaily,
      admDaily,
      expDaily,
      patDaily,
      diagMonthly,
      admMonthly,
      expMonthly,
      expByCat,
      admByStatus,
      diagBySample,
      patGender,
      patAge,
      docByDept,
      diagItems,
      recentAdm,
      recentDiag,
      payMethods,
    ] = await Promise.all([
      one(sql`SELECT count(*)::int AS total,
                count(*) FILTER (WHERE ${dhakaMonth("created_at")} = ${month})::int AS this_month,
                count(*) FILTER (WHERE ${dhakaDay("created_at")} = ${today})::int AS today
              FROM patients`),
      one(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE coalesce(status,'Active') = 'Active')::int AS active FROM doctors`),
      one(sql`SELECT count(*)::int AS total FROM departments`),
      one(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE coalesce(status,'Active') = 'Active')::int AS active,
                COALESCE(SUM(salary) FILTER (WHERE coalesce(status,'Active') = 'Active'), 0) AS salary FROM staff`),
      one(sql`SELECT count(*)::int AS rooms, COALESCE(SUM(bed_count),0)::int AS beds, COALESCE(SUM(occupied_beds),0)::int AS occupied FROM rooms`),
      one(sql`SELECT COALESCE(SUM(coalesce(quantity,1)),0)::int AS items,
                COALESCE(SUM(coalesce(price,0) * coalesce(quantity,1)),0) AS value,
                COALESCE(SUM(coalesce(quantity,1)) FILTER (WHERE status = 'Functional'),0)::int AS working,
                COALESCE(SUM(coalesce(quantity,1)) FILTER (WHERE status = 'Under Maintenance'),0)::int AS repair,
                COALESCE(SUM(coalesce(quantity,1)) FILTER (WHERE status = 'Non-functional'),0)::int AS broken
              FROM equipment`),
      one(sql`SELECT count(*)::int AS invoices,
                COALESCE(SUM(jsonb_array_length(coalesce(items,'[]'::jsonb))),0)::int AS tests,
                COALESCE(SUM(grand_total),0) AS billed, COALESCE(SUM(paid_amount),0) AS collected, COALESCE(SUM(due_amount),0) AS due,
                COALESCE(SUM(paid_amount) FILTER (WHERE ${dhakaMonth("created_at")} = ${month}),0) AS month_collected,
                COALESCE(SUM(paid_amount) FILTER (WHERE ${dhakaDay("created_at")} = ${today}),0) AS today_collected,
                count(*) FILTER (WHERE ${dhakaDay("created_at")} = ${today})::int AS today_invoices
              FROM diagnostic_invoices`),
      one(sql`SELECT count(*)::int AS admissions,
                count(*) FILTER (WHERE status = 'Admitted')::int AS admitted,
                count(*) FILTER (WHERE status = 'Discharged')::int AS discharged,
                COALESCE(SUM(grand_total),0) AS billed,
                COALESCE(SUM(grand_total - coalesce(due_amount,0)),0) AS collected,
                COALESCE(SUM(due_amount),0) AS due,
                COALESCE(SUM(grand_total - coalesce(due_amount,0)) FILTER (WHERE ${dhakaMonth("admission_date")} = ${month}),0) AS month_collected,
                COALESCE(SUM(grand_total - coalesce(due_amount,0)) FILTER (WHERE ${dhakaDay("admission_date")} = ${today}),0) AS today_collected,
                count(*) FILTER (WHERE ${dhakaDay("admission_date")} = ${today})::int AS today_admissions,
                count(*) FILTER (WHERE operation_name IS NOT NULL AND operation_name <> '')::int AS operations
              FROM admissions`),
      one(sql`SELECT count(*)::int AS entries, COALESCE(SUM(amount),0) AS total,
                COALESCE(SUM(amount) FILTER (WHERE substring(date,1,7) = ${month}),0) AS month,
                COALESCE(SUM(amount) FILTER (WHERE substring(date,1,10) = ${today}),0) AS today
              FROM expenses`),
      one(sql`SELECT (SELECT count(*)::int FROM shareholders WHERE coalesce(status,'Active') = 'Active') AS shareholders,
                (SELECT COALESCE(SUM(investment_amount),0) FROM shareholders) AS invested,
                (SELECT COALESCE(SUM(total_amount),0) FROM share_purchases WHERE coalesce(payment_status,'') <> 'CANCELLED') AS share_value,
                (SELECT COALESCE(SUM(paid_amount),0) FROM share_purchases WHERE coalesce(payment_status,'') <> 'CANCELLED') AS share_paid,
                (SELECT COALESCE(SUM(due_amount),0) FROM share_purchases WHERE coalesce(payment_status,'') <> 'CANCELLED') AS share_due,
                (SELECT COALESCE(SUM(amount),0) FROM shareholder_payouts) AS payouts`).catch(() => ({})),
      one(sql`SELECT (SELECT count(*)::int FROM pharmacies) AS pharmacies,
                (SELECT COALESCE(SUM(grand_total),0) FROM pharmacy_invoices) AS sales`).catch(() => ({})),

      // daily (last 30 days)
      many(sql`SELECT ${dhakaDay("created_at")} AS d, COALESCE(SUM(paid_amount),0) AS v, count(*)::int AS c
               FROM diagnostic_invoices WHERE ${dhakaDay("created_at")} >= ${since30} GROUP BY 1`),
      many(sql`SELECT ${dhakaDay("admission_date")} AS d, COALESCE(SUM(grand_total - coalesce(due_amount,0)),0) AS v, count(*)::int AS c
               FROM admissions WHERE ${dhakaDay("admission_date")} >= ${since30} GROUP BY 1`),
      many(sql`SELECT substring(date,1,10) AS d, COALESCE(SUM(amount),0) AS v FROM expenses WHERE substring(date,1,10) >= ${since30} GROUP BY 1`),
      many(sql`SELECT ${dhakaDay("created_at")} AS d, count(*)::int AS c FROM patients WHERE ${dhakaDay("created_at")} >= ${since30} GROUP BY 1`),

      // monthly (last 12 months)
      many(sql`SELECT ${dhakaMonth("created_at")} AS m, COALESCE(SUM(paid_amount),0) AS v FROM diagnostic_invoices
               WHERE ${dhakaDay("created_at")} >= ${since12} GROUP BY 1`),
      many(sql`SELECT ${dhakaMonth("admission_date")} AS m, COALESCE(SUM(grand_total - coalesce(due_amount,0)),0) AS v FROM admissions
               WHERE ${dhakaDay("admission_date")} >= ${since12} GROUP BY 1`),
      many(sql`SELECT substring(date,1,7) AS m, COALESCE(SUM(amount),0) AS v FROM expenses WHERE substring(date,1,10) >= ${since12} GROUP BY 1`),

      many(sql`SELECT category, COALESCE(SUM(amount),0) AS total, count(*)::int AS c FROM expenses GROUP BY category ORDER BY 2 DESC LIMIT 8`),
      many(sql`SELECT coalesce(status,'Admitted') AS status, count(*)::int AS c FROM admissions GROUP BY 1`),
      many(sql`SELECT coalesce(sample_status,'Pending') AS status, count(*)::int AS c FROM diagnostic_invoices GROUP BY 1`),
      many(sql`SELECT coalesce(nullif(gender,''),'Not set') AS gender, count(*)::int AS c FROM patients GROUP BY 1`),
      many(sql`SELECT CASE WHEN age IS NULL THEN 'Not set' WHEN age < 13 THEN '0–12' WHEN age < 19 THEN '13–18'
                    WHEN age < 41 THEN '19–40' WHEN age < 61 THEN '41–60' ELSE '60+' END AS band, count(*)::int AS c
               FROM patients GROUP BY 1`),
      many(sql`SELECT coalesce(nullif(department,''),'Other') AS department, count(*)::int AS c FROM doctors GROUP BY 1 ORDER BY 2 DESC`),
      many(sql`SELECT items FROM diagnostic_invoices ORDER BY created_at DESC LIMIT 2000`),
      many(sql`SELECT id, admission_no, patient_name, room_number, bed_number, doctor_name, status, grand_total, due_amount, admission_date
               FROM admissions ORDER BY admission_date DESC NULLS LAST LIMIT 5`),
      many(sql`SELECT id, invoice_no, patient_name, doctor_name, grand_total, due_amount, payment_status, sample_status, created_at,
                 jsonb_array_length(coalesce(items,'[]'::jsonb))::int AS tests
               FROM diagnostic_invoices ORDER BY created_at DESC LIMIT 5`),
      many(sql`SELECT method, SUM(v) AS total FROM (
                 SELECT coalesce(nullif(payment_method,''),'Cash') AS method, paid_amount AS v FROM diagnostic_invoices
                 UNION ALL
                 SELECT coalesce(nullif(payment_method,''),'Cash') AS method, grand_total - coalesce(due_amount,0) AS v FROM admissions
               ) t GROUP BY method ORDER BY 2 DESC`),
    ]);

    // most ordered tests
    const testMap = new Map();
    for (const row of diagItems) {
      for (const it of Array.isArray(row.items) ? row.items : []) {
        const name = it?.testName || "Test";
        const cur = testMap.get(name) || { name, count: 0, revenue: 0 };
        cur.count += n(it.quantity) || 1;
        cur.revenue += n(it.finalAmount ?? it.price);
        testMap.set(name, cur);
      }
    }
    const topTests = [...testMap.values()].sort((a, b) => b.count - a.count).slice(0, 6);

    const byKey = (rows, key) => new Map(rows.map((r) => [r[key], r]));
    const dD = byKey(diagDaily, "d"), aD = byKey(admDaily, "d"), eD = byKey(expDaily, "d"), pD = byKey(patDaily, "d");
    const daily = days.map((d) => {
      const diagnostic = n(dD.get(d)?.v), admission = n(aD.get(d)?.v), expense = n(eD.get(d)?.v);
      return { date: d, diagnostic, admission, income: diagnostic + admission, expense, newPatients: n(pD.get(d)?.c) };
    });
    const dM = byKey(diagMonthly, "m"), aM = byKey(admMonthly, "m"), eM = byKey(expMonthly, "m");
    const monthly = months.map((m) => {
      const income = n(dM.get(m)?.v) + n(aM.get(m)?.v), expense = n(eM.get(m)?.v);
      return { month: m, diagnostic: n(dM.get(m)?.v), admission: n(aM.get(m)?.v), income, expense, net: income - expense };
    });

    const income = n(diag.collected) + n(adm.collected);
    const monthIncome = n(diag.month_collected) + n(adm.month_collected);

    res.json({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        today: {
          income: n(diag.today_collected) + n(adm.today_collected),
          expense: n(exp.today),
          newPatients: n(patients.today),
          diagnosticInvoices: n(diag.today_invoices),
          admissions: n(adm.today_admissions),
        },
        thisMonth: { income: monthIncome, expense: n(exp.month), net: monthIncome - n(exp.month), newPatients: n(patients.this_month) },
        totals: {
          income,
          expense: n(exp.total),
          net: income - n(exp.total),
          due: n(diag.due) + n(adm.due),
          patients: n(patients.total),
          doctors: n(doctors.total),
          activeDoctors: n(doctors.active),
          departments: n(departments.total),
          staff: n(staffRow.total),
          activeStaff: n(staffRow.active),
          monthlySalary: n(staffRow.salary),
          expenseEntries: n(exp.entries),
        },
        diagnostic: { invoices: n(diag.invoices), tests: n(diag.tests), billed: n(diag.billed), collected: n(diag.collected), due: n(diag.due) },
        admissions: {
          total: n(adm.admissions),
          admitted: n(adm.admitted),
          discharged: n(adm.discharged),
          operations: n(adm.operations),
          billed: n(adm.billed),
          collected: n(adm.collected),
          due: n(adm.due),
        },
        beds: { rooms: n(beds.rooms), total: n(beds.beds), occupied: n(beds.occupied) },
        equipment: { items: n(equipmentRow.items), value: n(equipmentRow.value), working: n(equipmentRow.working), repair: n(equipmentRow.repair), broken: n(equipmentRow.broken) },
        shareholders: {
          count: n(share.shareholders),
          invested: n(share.invested),
          shareValue: n(share.share_value),
          sharePaid: n(share.share_paid),
          shareDue: n(share.share_due),
          payouts: n(share.payouts),
        },
        pharmacy: { pharmacies: n(pharm.pharmacies), sales: n(pharm.sales) },
        daily,
        monthly,
        expenseByCategory: expByCat.map((r) => ({ category: r.category || "Other", total: n(r.total), count: n(r.c) })),
        admissionsByStatus: admByStatus.map((r) => ({ status: r.status, count: n(r.c) })),
        diagnosticBySample: diagBySample.map((r) => ({ status: r.status, count: n(r.c) })),
        patientsByGender: patGender.map((r) => ({ gender: r.gender, count: n(r.c) })),
        patientsByAge: patAge.map((r) => ({ band: r.band, count: n(r.c) })),
        doctorsByDepartment: docByDept.map((r) => ({ department: r.department, count: n(r.c) })),
        paymentMethods: payMethods.map((r) => ({ method: r.method, total: n(r.total) })),
        topTests,
        recentAdmissions: recentAdm.map((r) => ({
          id: r.id,
          admissionNo: r.admission_no,
          patientName: r.patient_name,
          room: [r.room_number, r.bed_number].filter(Boolean).join(" · "),
          doctorName: r.doctor_name,
          status: r.status,
          grandTotal: n(r.grand_total),
          due: n(r.due_amount),
          date: r.admission_date,
        })),
        recentDiagnostic: recentDiag.map((r) => ({
          id: r.id,
          invoiceNo: r.invoice_no,
          patientName: r.patient_name,
          doctorName: r.doctor_name,
          tests: n(r.tests),
          grandTotal: n(r.grand_total),
          due: n(r.due_amount),
          paymentStatus: r.payment_status,
          sampleStatus: r.sample_status,
          date: r.created_at,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};
