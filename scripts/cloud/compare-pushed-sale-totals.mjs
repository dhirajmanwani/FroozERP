/**
 * Where a counter's printed bill and the cloud's saved bill disagree. Reads, and changes nothing.
 *
 * A counter prices a bill itself and prints it. When it pushes, the cloud prices it AGAIN --
 * charges from the stored charge types, Mandi Tax from the shop's own configuration -- and `sales`
 * keeps that figure. Every report, every statement and the ledger read it. The counter's own
 * declaration is kept too, in `sync_pos_sale_staging.payload`, so the two can be compared, and
 * this command is that comparison.
 *
 * Written on 2026-12-18, when the Dashboard read 18,663.77 and Sales History 18,646.01 over the
 * same 23 bills. The Dashboard reads this computer's own rows; the reports read the cloud. Both
 * were adding up correctly -- they were adding up two different sets of figures for the same
 * bills, and nothing anywhere said so.
 *
 * A difference here is not a bookkeeping error: the cloud's figure is the one in the books. It
 * means the bill the customer was handed and the bill the shop recorded are not the same, and the
 * line below names which part of it moved, so the cause (a charge rate changed after the counter
 * last cached it, a Mandi Tax rule the counter did not know about) can be settled.
 *
 * Usage, from the repo root, with DATABASE_URL (or DATABASE_PUBLIC_URL) set in the shell:
 *
 *   node scripts/cloud/compare-pushed-sale-totals.mjs               (the last 30 days)
 *   node scripts/cloud/compare-pushed-sale-totals.mjs 2026-12-18    (one day)
 *
 * Never pass a connection string on the command line -- it would land in the shell history.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("../../backend/node_modules/pg");

const connectionString = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_PUBLIC_URL or DATABASE_URL is required");
  process.exit(1);
}

const day = (process.argv[2] || "").trim();
if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
  console.error("Give the day as YYYY-MM-DD, or leave it out for the last 30 days.");
  process.exit(1);
}

const money = (value) => Number(value || 0).toFixed(2);

const client = new Client({ connectionString });

try {
  await client.connect();

  const result = await client.query(
    `SELECT s.id,
            s.invoice_no,
            s.sale_date::text                                   AS sale_date,
            st.payload->>'bill_no'                               AS bill_no,
            COALESCE(s.sale_status, 'COMPLETED')                 AS sale_status,
            s.total_amount::numeric                              AS cloud_total,
            s.gross_amount::numeric                              AS cloud_gross,
            COALESCE(s.item_discount_amount, 0)::numeric         AS cloud_item_discount,
            COALESCE(s.invoice_discount_amount, 0)::numeric      AS cloud_bill_discount,
            COALESCE(s.tax_amount, 0)::numeric                   AS cloud_tax,
            COALESCE(s.other_charges_amount, 0)::numeric         AS cloud_charges,
            (st.payload->>'net_total')::numeric                  AS device_total,
            (st.payload->>'gross_total')::numeric                AS device_gross,
            COALESCE((st.payload->>'item_discount_total')::numeric, 0)   AS device_item_discount,
            COALESCE((st.payload->>'bill_discount_total')::numeric, 0)   AS device_bill_discount,
            COALESCE((st.payload->>'tax_total')::numeric, 0)             AS device_tax,
            COALESCE((st.payload->>'other_charges_amount')::numeric, 0)  AS device_charges
     FROM sync_pos_sale_staging st
     JOIN sales s ON s.offline_invoice_ref = st.offline_invoice_ref
     WHERE st.payload->>'net_total' IS NOT NULL
       AND ($1::date IS NULL OR s.sale_date = $1::date)
       AND ($1::date IS NOT NULL OR s.sale_date >= CURRENT_DATE - INTERVAL '30 days')
     ORDER BY s.sale_date, s.id`,
    [day || null]
  );

  const rows = result.rows;
  if (rows.length === 0) {
    console.log(day ? `No pushed bills on ${day}.` : "No pushed bills in the last 30 days.");
    console.log("Only bills a counter pushed are compared here; a bill billed in the browser was");
    console.log("priced once, by the cloud, so there is nothing to compare.");
    process.exit(0);
  }

  const apart = rows.filter((row) => Math.abs(Number(row.cloud_total) - Number(row.device_total)) > 0.005);

  console.log(`Pushed bills compared : ${rows.length}`);
  console.log(`Counter and cloud agree: ${rows.length - apart.length}`);
  console.log(`They disagree on       : ${apart.length}`);
  console.log("");

  if (apart.length === 0) {
    console.log("Every pushed bill is saved for exactly what the counter printed.");
    process.exit(0);
  }

  const part = (label, cloudKey, deviceKey) => (row) => {
    const diff = Number(row[cloudKey]) - Number(row[deviceKey]);
    return Math.abs(diff) > 0.005 ? `${label} ${diff > 0 ? "+" : ""}${money(diff)}` : null;
  };
  const parts = [
    part("gross", "cloud_gross", "device_gross"),
    part("item discount", "cloud_item_discount", "device_item_discount"),
    part("bill discount", "cloud_bill_discount", "device_bill_discount"),
    part("tax", "cloud_tax", "device_tax"),
    part("charges", "cloud_charges", "device_charges"),
  ];

  console.log("Bill                 Date        Counter      Cloud   Difference  What moved");
  let total = 0;
  for (const row of apart) {
    const diff = Number(row.cloud_total) - Number(row.device_total);
    total += diff;
    const named = parts.map((fn) => fn(row)).filter(Boolean);
    console.log(
      `${String(row.bill_no || row.invoice_no || row.id).padEnd(20)} ${row.sale_date}  ${money(row.device_total).padStart(9)}  ${money(row.cloud_total).padStart(9)}  ${(diff > 0 ? "+" : "") + money(diff)}  ${named.length ? named.join(", ") : "nothing named -- rounding only"}`
    );
  }
  console.log("");
  console.log(`The books hold ${money(total)} ${Number(total) >= 0 ? "more" : "less"} than the counters printed, over these bills.`);
  console.log("The cloud's figure is the one in the reports, the statements and the ledger.");
} catch (error) {
  console.error(`Could not read the database: ${error.message}`);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
