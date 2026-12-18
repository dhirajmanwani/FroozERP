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
 * **A difference is not automatically a bookkeeping error, and the first run taught that the hard
 * way.** It named one bill, 181226-014, 17.76 apart on the bill discount -- and the cause was an
 * EDIT. The staging payload is what the counter pushed; `sales` is the bill AS IT STANDS NOW. A
 * bill edited or cancelled after it was pushed is bound to differ, and that difference is the edit
 * working. Those bills are listed apart and left out of the total, because calling them a
 * shortfall is a figure that is simply wrong -- the defect this whole command exists to find.
 *
 * What is left -- a bill nobody touched whose figures still differ -- is the real thing: the bill
 * the customer was handed and the bill the shop recorded are not the same, and the line names
 * which part moved, so the cause (a charge rate changed after the counter last cached it, a Mandi
 * Tax rule the counter did not know about) can be settled.
 *
 * Usage, from the repo root, with DATABASE_URL (or DATABASE_PUBLIC_URL) set in the shell:
 *
 *   node scripts/cloud/compare-pushed-sale-totals.mjs               (the last 30 days)
 *   node scripts/cloud/compare-pushed-sale-totals.mjs 2026-12-18    (one day)
 *
 * Never pass a connection string on the command line -- it would land in the shell history.
 */

import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export const money = (value) => Number(value || 0).toFixed(2);

/** A bill changed after it was pushed is MEANT to differ from what was pushed. */
export const changedAfterPush = (row = {}) => Boolean(
  row.edited_at || row.cancelled_at
  || row.sale_status === "EDITED" || row.sale_status === "CANCELLED"
);

/**
 * Split the compared bills three ways: those that agree, those changed since they were pushed, and
 * those genuinely priced apart. Only the last group is a problem, and only it is totalled.
 *
 * A paisa of slack (0.005) because both sides are money rounded to two places.
 */
export const classifyPushedBills = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  const differs = list.filter((row) => Math.abs(Number(row.cloud_total) - Number(row.device_total)) > 0.005);
  const changedSince = differs.filter((row) => changedAfterPush(row));
  const apart = differs.filter((row) => !changedAfterPush(row));
  const total = apart.reduce((sum, row) => sum + (Number(row.cloud_total) - Number(row.device_total)), 0);
  return {
    compared: list.length,
    agree: list.length - differs.length,
    changedSince,
    apart,
    total: Number(total.toFixed(2)),
  };
};

/** Which part of a bill moved: gross, a discount, tax or charges. Only the parts that did. */
export const whatMoved = (row = {}) => [
  ["gross", "cloud_gross", "device_gross"],
  ["item discount", "cloud_item_discount", "device_item_discount"],
  ["bill discount", "cloud_bill_discount", "device_bill_discount"],
  ["tax", "cloud_tax", "device_tax"],
  ["charges", "cloud_charges", "device_charges"],
].flatMap(([label, cloudKey, deviceKey]) => {
  const diff = Number(row[cloudKey]) - Number(row[deviceKey]);
  return Math.abs(diff) > 0.005 ? [`${label} ${diff > 0 ? "+" : ""}${money(diff)}`] : [];
});

const BILLS_SQL = `
  SELECT s.id,
         s.invoice_no,
         s.sale_date::text                                   AS sale_date,
         st.payload->>'bill_no'                               AS bill_no,
         COALESCE(s.sale_status, 'COMPLETED')                 AS sale_status,
         s.edited_at,
         s.edit_reason,
         s.cancelled_at,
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
  ORDER BY s.sale_date, s.id
`;

const label = (row) => String(row.bill_no || row.invoice_no || row.id).padEnd(20);

export const printComparison = (rows, log = console.log) => {
  const { compared, agree, changedSince, apart, total } = classifyPushedBills(rows);

  log(`Pushed bills compared    : ${compared}`);
  log(`Counter and cloud agree  : ${agree}`);
  log(`Edited or cancelled later: ${changedSince.length}`);
  log(`Genuinely priced apart   : ${apart.length}`);
  log("");

  if (changedSince.length > 0) {
    log("Changed after it was pushed -- the difference IS the change, not a disagreement:");
    for (const row of changedSince) {
      const diff = Number(row.cloud_total) - Number(row.device_total);
      const what = row.cancelled_at || row.sale_status === "CANCELLED" ? "cancelled" : "edited";
      log(`  ${label(row)} ${row.sale_date}  pushed ${money(row.device_total)}, now ${money(row.cloud_total)} (${diff > 0 ? "+" : ""}${money(diff)}), ${what}${row.edit_reason ? `: ${row.edit_reason}` : ""}`);
    }
    log("");
  }

  if (apart.length === 0) {
    log("Every pushed bill nobody touched is saved for exactly what the counter printed.");
    return;
  }

  log("Bill                 Date        Counter      Cloud   Difference  What moved");
  for (const row of apart) {
    const diff = Number(row.cloud_total) - Number(row.device_total);
    const named = whatMoved(row);
    log(`${label(row)} ${row.sale_date}  ${money(row.device_total).padStart(9)}  ${money(row.cloud_total).padStart(9)}  ${diff > 0 ? "+" : ""}${money(diff)}  ${named.length ? named.join(", ") : "nothing named -- rounding only"}`);
  }
  log("");
  log(`Over the bills nobody touched, the books hold ${money(Math.abs(total))} ${total >= 0 ? "more" : "less"} than the counters printed.`);
  log("The cloud's figure is the one in the reports, the statements and the ledger.");
};

const main = async () => {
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

  const { Client } = require("../../backend/node_modules/pg");
  const client = new Client({ connectionString });
  try {
    await client.connect();
    const result = await client.query(BILLS_SQL, [day || null]);
    if (result.rows.length === 0) {
      console.log(day ? `No pushed bills on ${day}.` : "No pushed bills in the last 30 days.");
      console.log("Only bills a counter pushed are compared here; a bill billed in the browser was");
      console.log("priced once, by the cloud, so there is nothing to compare.");
      return;
    }
    printComparison(result.rows);
  } finally {
    await client.end().catch(() => {});
  }
};

// Only when run as the command, so importing this file for a test opens no database and prints
// nothing.
//
// `fileURLToPath`, never `new URL(...).pathname`: on Windows that pathname is `/F:/FroozERP/...`,
// which `path.resolve` turns into `\F:\FroozERP\...` -- a leading separator `process.argv[1]` never
// has. That mistake made `inspect-local-db.mjs` print nothing at all on every real run (PR #136).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`Could not read the database: ${error?.message || error}`);
    process.exit(1);
  });
}
