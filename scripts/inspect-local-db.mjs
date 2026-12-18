#!/usr/bin/env node
/**
 * Look inside this device's local SQLite database, read-only, and say what is in it.
 *
 * ## Why this exists
 *
 * On 2026-09-07 the shop's app opened onto the activation screen with a device id it had never had
 * before, and `%APPDATA%\com.srtcompany.froozerp` was down to four entries -- the webview profile
 * and `cloud-network-policy.json` were gone. The only question that mattered was whether the
 * business data was still there, and there was no way to answer it: the app could not be signed
 * into, the file size alone proves nothing, and the machine has no SQLite client.
 *
 * A local-first system whose whole promise is "the data is on this computer" must be able to show
 * that the data is on this computer, without being signed in and without extra software. That is
 * this script.
 *
 * ## Safety
 *
 * Opens read-only and never writes. Prints **counts and identifiers only** -- never a customer, a
 * price or an amount -- so the output can be pasted into a chat or an issue while a shop is down.
 *
 * ## The day's bills
 *
 * On 2026-12-18 the Dashboard's "Today's Sales" read higher than the same day in Sales History:
 * the Dashboard counts this computer's own `local_pos_invoices` rows, Sales History counts the
 * cloud's. Answering "which bills does this laptop hold that the cloud does not" needed the one
 * thing nobody had: a look inside. `--bills` prints that day's rows by id, status and sync state,
 * and names the two shapes that make the totals disagree -- a bill held twice under different ids,
 * and a bill the cloud has never acknowledged. Still no amounts, so the output stays pasteable.
 *
 * Usage:
 *   node scripts/inspect-local-db.mjs
 *   node scripts/inspect-local-db.mjs "D:\\some\\other\\froozerp-local.sqlite3"
 *   node scripts/inspect-local-db.mjs --bills            (today's bills on this computer)
 *   node scripts/inspect-local-db.mjs --bills 2026-12-18
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const APP_DIR_NAME = "com.srtcompany.froozerp";
const DB_FILE = "froozerp-local.sqlite3";

const defaultDatabasePath = () => {
  const roaming = process.env.APPDATA
    || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(roaming, APP_DIR_NAME, DB_FILE);
};

/**
 * Tables whose row counts mean "there is a business in here", by name in the local schema.
 *
 * Deliberately resolved against the tables the database actually has rather than assumed. The
 * first version of this script hardcoded a guessed list, and every guess that missed printed
 * "table not present" -- which reads as "empty" and is not the same thing at all. On a shop that
 * had just lost its database, that is precisely the wrong way to be wrong.
 */
const BUSINESS_TABLE_HINTS = ["product", "sale", "invoice", "bill", "purchase", "part", "stock", "inventory", "lot", "customer", "supplier", "payment", "order", "user"];

const openDatabase = async (file) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (error) {
    console.error("This Node cannot open SQLite files (needs Node 22 or newer).");
    console.error(String(error?.message || error));
    process.exit(2);
  }
  // Read-only, always. This script runs when a shop is already in trouble; it must not be capable
  // of making that worse, even by a schema touch on open.
  return new DatabaseSync(file, { readOnly: true });
};

/** Today where the shop is, not in UTC: a bill is dated by the counter's own calendar. */
const localDateKey = (date = new Date()) => date.toLocaleDateString("en-CA");

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A token that was plainly meant as a date: it starts with a digit and holds nothing but a date's
 *  characters. A database path never looks like this, so one can follow `--bills` unambiguously. */
const LOOKS_LIKE_A_DATE = /^\d[\d\-/.]*$/;

/** ISO shape AND a real day: `2026-13-45` has the shape and is not a date. */
const isCalendarDate = (value) => {
  if (!ISO_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

/**
 * The arguments, kept apart from the path so `--bills` can be given with or without a date and
 * with or without a database. An unparseable date is refused rather than quietly read as today,
 * because "today" printed under a heading naming another day is worse than an error.
 */
export const readArguments = (argv = []) => {
  const rest = [];
  let bills = false;
  let billsDate = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "--bills") {
      bills = true;
      const next = argv[i + 1] === undefined ? "" : String(argv[i + 1]);
      if (next && !next.startsWith("--") && (isCalendarDate(next) || LOOKS_LIKE_A_DATE.test(next))) {
        if (!isCalendarDate(next)) return { error: `--bills wants a date as YYYY-MM-DD (got ${next}).` };
        billsDate = next;
        i += 1;
      }
      continue;
    }
    rest.push(arg);
  }
  return { file: rest[0] || "", bills, billsDate };
};

/**
 * What the day's rows say about themselves. Two shapes make the Dashboard disagree with the cloud:
 *
 * - **twins**: two rows carrying the same `server_sale_id` under different ids -- the counter's own
 *   bill and a copy pulled back down from the cloud. The pull guards against this by looking for an
 *   existing row with that `server_sale_id`, so a bill whose push was only ever acknowledged as a
 *   `duplicate` (no payload, so no `server_sale_id` stored) slips past the guard.
 * - **unacknowledged**: a row with no `server_sale_id` at all. Either it never reached the cloud, or
 *   the acknowledgement that would have carried the id never arrived.
 *
 * A cancelled row is reported separately because no total counts it on either side.
 */
export const summariseBills = (rows = []) => {
  const live = rows.filter((row) => String(row.status || "").toUpperCase() !== "CANCELLED");
  const cancelled = rows.length - live.length;
  const byServerId = new Map();
  for (const row of live) {
    const key = row.server_sale_id === null || row.server_sale_id === undefined || String(row.server_sale_id).trim() === ""
      ? null
      : String(row.server_sale_id);
    if (key === null) continue;
    if (!byServerId.has(key)) byServerId.set(key, []);
    byServerId.get(key).push(row);
  }
  const twins = [...byServerId.entries()].filter(([, group]) => group.length > 1);
  const unacknowledged = live.filter((row) => !row.server_sale_id || !String(row.server_sale_id).trim());
  const extraRows = twins.reduce((sum, [, group]) => sum + group.length - 1, 0);
  return { total: rows.length, live: live.length, cancelled, twins, unacknowledged, extraRows };
};

const reportBills = (db, tables, day) => {
  console.log(`\nBills this computer holds for ${day}:`);
  if (!tables.includes("local_pos_invoices")) {
    console.log("  (this database has no local_pos_invoices table)");
    return;
  }
  const rows = db.prepare(
    `SELECT id, bill_no, server_invoice_no, server_sale_id, status, sync_status, device_id, branch_id
     FROM local_pos_invoices
     WHERE substr(bill_date, 1, 10) = ?
     ORDER BY bill_datetime, created_at`,
  ).all(day);
  if (rows.length === 0) {
    console.log("  (none -- this computer holds no bill dated that day)");
    return;
  }
  const summary = summariseBills(rows);
  console.log(`  rows: ${summary.total}   counted by the Dashboard: ${summary.live}   cancelled: ${summary.cancelled}`);
  for (const row of rows) {
    const cloud = row.server_sale_id ? `cloud=${row.server_sale_id}` : "cloud=NOT ACKNOWLEDGED";
    console.log(`  ${row.id}  bill=${row.bill_no || row.server_invoice_no || "?"}  ${cloud}  status=${row.status || "?"}  sync=${row.sync_status || "?"}  device=${row.device_id || "?"}  branch=${row.branch_id ?? "?"}`);
  }
  console.log("");
  if (summary.twins.length > 0) {
    console.log(`  HELD TWICE: ${summary.twins.length} cloud bill(s) are here under more than one id, which is ${summary.extraRows} row(s) too many.`);
    for (const [serverSaleId, group] of summary.twins) {
      console.log(`    cloud sale ${serverSaleId}: ${group.map((row) => row.id).join("  ")}`);
    }
  }
  if (summary.unacknowledged.length > 0) {
    console.log(`  NOT ACKNOWLEDGED BY THE CLOUD: ${summary.unacknowledged.length} row(s) -- ${summary.unacknowledged.map((row) => row.id).join("  ")}`);
  }
  if (summary.twins.length === 0 && summary.unacknowledged.length === 0) {
    console.log("  Every bill here is held once and acknowledged by the cloud. If the totals still");
    console.log("  disagree, the difference is in the figures on these bills, not in which bills they are.");
  }
};

const main = async () => {
  const args = readArguments(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    process.exit(2);
  }
  const file = args.file || defaultDatabasePath();
  console.log(`Database: ${file}`);

  if (!fs.existsSync(file)) {
    console.log("RESULT: this file does not exist.");
    process.exit(1);
  }
  const stat = fs.statSync(file);
  console.log(`Size: ${stat.size.toLocaleString("en-IN")} bytes`);
  console.log(`Last changed: ${stat.mtime.toISOString()}`);

  // A -wal alongside means recent writes may not be in the main file yet. Worth saying, because it
  // changes what a size on disk means.
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(file + suffix)) {
      console.log(`Companion file present: ${path.basename(file)}${suffix} (${fs.statSync(file + suffix).size} bytes)`);
    }
  }

  const db = await openDatabase(file);

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
  console.log(`\nTables in this database: ${tables.length}`);
  if (tables.length === 0) {
    console.log("RESULT: the file has no tables at all. It is not a FroozERP database.");
    return;
  }

  // Count every table, not a list somebody remembered. A table this script has never heard of
  // holding a thousand rows is exactly the evidence that matters, and a hardcoded list hides it.
  const counts = [];
  for (const table of tables) {
    try {
      const { count } = db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get();
      counts.push([table, Number(count) || 0]);
    } catch (error) {
      counts.push([table, `unreadable: ${error.message}`]);
    }
  }

  const populated = counts.filter(([, count]) => typeof count === "number" && count > 0);
  const unreadable = counts.filter(([, count]) => typeof count !== "number");

  console.log("\nTables that have rows in them:");
  if (populated.length === 0) console.log("  (none -- every table is empty)");
  for (const [table, count] of populated.sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(8)}  ${table}`);
  }
  console.log(`\nEmpty tables: ${counts.length - populated.length - unreadable.length} of ${counts.length}`);
  for (const [table, reason] of unreadable) console.log(`  ${table}: ${reason}`);

  // "Is there a business in here" is judged on the tables that would hold one, whatever they are
  // called, and never on a table failing to exist.
  const businessRows = populated
    .filter(([table]) => BUSINESS_TABLE_HINTS.some((hint) => table.toLowerCase().includes(hint)))
    .reduce((total, [, count]) => total + count, 0);

  // The identity rows, because a missing one is what sends the app to the activation screen. Ids
  // and status only -- these are not secrets and they are exactly what a diagnosis needs.
  if (tables.includes("local_device_identity")) {
    const rows = db.prepare(
      "SELECT device_id, device_name, registration_status, branch_id FROM local_device_identity ORDER BY device_id",
    ).all();
    console.log("\nDevice identities recorded here:");
    if (rows.length === 0) console.log("  (none -- this is why the app asks to be activated)");
    for (const row of rows) {
      console.log(`  ${row.device_id}  status=${row.registration_status || "?"}  branch=${row.branch_id ?? "?"}  name=${row.device_name || "?"}`);
    }
  }

  if (args.bills) reportBills(db, tables, args.billsDate || localDateKey());

  console.log("");
  console.log(businessRows > 0
    ? `RESULT: this database holds business data -- ${businessRows} rows in tables that carry products, stock, bills, purchases, parties or accounts.`
    : "RESULT: this database has the FroozERP tables and no business rows in any of them. It is a fresh database.");

  db.close();
};

// Only when run as the command. The two pure helpers above are exported so a test can hold them
// to their rules, and importing this file must not open a database or print anything.
//
// `fileURLToPath`, never `new URL(...).pathname`: on Windows that pathname is `/F:/FroozERP/...`,
// which `path.resolve` turns into `\F:\FroozERP\...` -- a leading separator that `process.argv[1]`
// never has. The comparison was then false on every Windows run and the script printed nothing at
// all, which is the one way for a diagnostic to fail that tells you nothing.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`Could not inspect the database: ${error?.message || error}`);
    process.exit(1);
  });
}
