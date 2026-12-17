#!/usr/bin/env node
/**
 * Replay the shop's existing documents into the double-entry ledger.
 *
 * ## What it is for
 *
 * The ledger has been built, wired to every write path and read back out as statements, with the
 * posting switch off the whole way, so no figure on any screen has moved. The last thing between
 * the shop and real books is history: a ledger switched on today could only state the days after
 * today, and "Ledger vs Reports" -- the screen the owner checks the ledger with -- would report
 * every historical figure as a difference.
 *
 * This reads each document the shop already has and posts the journal entry the live path would
 * have posted for it, through the same posting map. It then prints the ledger's statements beside
 * the operational reports, month by month, so the owner can see whether the two agree BEFORE
 * anything is committed.
 *
 * ## What it refuses, and why each one
 *
 *   * **Nothing is written without `--apply`.** The dry run is a real run that is rolled back: it
 *     posts everything, reads the statements back and prints the comparison, then throws it away.
 *     A dry run that only counted rows could not tell anybody whether the books balance.
 *   * **It reads one variable: `DATABASE_URL`.** The migration runner prefers DATABASE_PUBLIC_URL,
 *     and that preference has already sent a command to the wrong database once. If both are set
 *     and differ, this stops and says which one to name.
 *   * **`--apply` also needs `--confirm <database>`,** and the value must equal what
 *     `current_database()` reports -- the database the connection actually reached, never the name
 *     read off the connection string.
 *   * **A document it cannot place stops `--apply`.** An expense whose payment mode the ledger
 *     cannot name is a question, and a run must not answer it by filing the money somewhere
 *     plausible.
 *   * **Books that do not balance stop `--apply`.** That is the whole point of the dry run.
 *   * **It changes no operational row, ever.** It inserts journal entries and journal entry lines
 *     and nothing else. No bill, lot, payment or balance is touched, read-only is the only access
 *     it has to the shop's own data.
 *   * **It does not turn the posting switch on.** That is the owner's decision and a separate
 *     step, after he has read the comparison this prints.
 *
 * ## Usage
 *
 *     $env:DATABASE_URL = "..."                        # never pasted into chat
 *     node scripts/accounting/replay-ledger.mjs                        # dry run, whole history
 *     node scripts/accounting/replay-ledger.mjs --from 2026-04-01
 *     node scripts/accounting/replay-ledger.mjs --apply --confirm <database-name>
 *     node scripts/accounting/replay-ledger.mjs --remove 3 --apply --confirm <database-name>
 *
 *     --from / --to     limit the documents replayed by date (opening balances are always in:
 *                       they have no date of their own, they are the position the range starts at)
 *     --company <id>    which company (default: the only one, or stop and ask)
 *     --books-start     the date opening balances are posted on (default: the day before the
 *                       earliest document, or --from)
 *     --remove <batch>  throw a previous replay away: its entries and nothing else
 *     --apply           commit. Without it, everything is rolled back.
 */

import process from "node:process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("../../backend/node_modules/pg");
const {
  finishBackfillBatch,
  removeBackfillBatch,
  replayLedger,
  startBackfillBatch,
} = require("../../backend/ledgerBackfill.js");
const {
  buildBalanceSheet,
  buildProfitAndLoss,
  buildTrialBalance,
  compareWithOperational,
  trialBalanceSql,
} = require("../../backend/ledgerStatements.js");
const { financialTotalsSql, profitAndLossFromTotals } = require("../../backend/financialTotals.js");

const argumentValue = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1] || null;
};
const hasFlag = (name) => process.argv.includes(name);

const rupees = (value) => {
  const number = Number(value || 0);
  const sign = number < 0 ? "-" : "";
  return `${sign}₹${Math.abs(number).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const pad = (text, width) => String(text).padEnd(width);
const padStart = (text, width) => String(text).padStart(width);

const monthsBetween = (from, to) => {
  const months = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor <= end) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth();
    const first = `${year}-${String(month + 1).padStart(2, "0")}-01`;
    const last = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    months.push({ code: `${year}-${String(month + 1).padStart(2, "0")}`, from: first, to: last });
    cursor = new Date(Date.UTC(year, month + 1, 1));
  }
  return months;
};

const readTrialBalance = async (client, { companyId, branchId = null, dateFrom = null, dateTo }) => {
  const result = await client.query(trialBalanceSql, [dateFrom, dateTo, branchId, companyId]);
  return result.rows;
};

async function main() {
  // `DATABASE_URL` alone, never the `DATABASE_PUBLIC_URL || DATABASE_URL` every read-only ops
  // command uses. That convenience is what once sent the migration runner to the wrong database,
  // and this command writes.
  const env = process.env;
  const url = String(env.DATABASE_URL ?? "").trim();
  const publicUrl = String(env.DATABASE_PUBLIC_URL ?? "").trim();
  if (!url) {
    throw new Error(
      publicUrl
        ? "DATABASE_URL is not set, but DATABASE_PUBLIC_URL is. This command reads only DATABASE_URL.\n"
          + "Set DATABASE_URL to the database you mean to post into, and clear the other:\n"
          + "  Remove-Item Env:DATABASE_PUBLIC_URL"
        : "DATABASE_URL is not set. Set it to the database you mean to post into.\n"
          + "(This command reads only DATABASE_URL, never DATABASE_PUBLIC_URL.)"
    );
  }
  if (publicUrl && publicUrl !== url) {
    throw new Error(
      "DATABASE_PUBLIC_URL and DATABASE_URL are both set and point at different places.\n"
        + "This command reads only DATABASE_URL and will not run while a second, different database\n"
        + "is named in the shell.\n\n"
        + "If DATABASE_URL is the one you mean, clear the other:   Remove-Item Env:DATABASE_PUBLIC_URL\n"
        + "If DATABASE_PUBLIC_URL is the one you mean, copy it:    $env:DATABASE_URL = $env:DATABASE_PUBLIC_URL"
    );
  }
  const connectionString = url;

  const apply = hasFlag("--apply");
  const confirm = argumentValue("--confirm");
  const fromDate = argumentValue("--from");
  const toDate = argumentValue("--to");
  const removeBatch = argumentValue("--remove");
  const requestedCompany = argumentValue("--company");

  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  let committed = false;
  try {
    const database = (await client.query("SELECT current_database() AS name")).rows[0].name;
    console.log(`Database : ${database}`);
    console.log(`Mode     : ${apply ? "APPLY (will commit)" : "dry run (everything is rolled back)"}`);
    if (apply && confirm !== database) {
      throw new Error(
        `--apply needs --confirm ${database} (the database this connection actually reached), not ${confirm || "(nothing)"}`
      );
    }

    const companies = await client.query("SELECT id, name FROM companies ORDER BY id");
    let companyId = requestedCompany ? Number(requestedCompany) : null;
    if (!companyId) {
      if (companies.rows.length !== 1) {
        throw new Error(
          `This database has ${companies.rows.length} companies. Name one with --company <id>: ${companies.rows.map((row) => `${row.id}=${row.name}`).join(", ")}`
        );
      }
      companyId = companies.rows[0].id;
    }
    console.log(`Company  : ${companyId} (${companies.rows.find((row) => row.id === companyId)?.name || "unknown"})`);

    await client.query("BEGIN");

    if (removeBatch) {
      const removal = await removeBackfillBatch(client, { batchId: Number(removeBatch) });
      if (removal.error) throw new Error(removal.error);
      console.log(`\nRemoved replay ${removeBatch}: ${removal.removedEntries} entries, ${removal.removedLines} lines.`);
      if (apply) {
        await client.query("COMMIT");
        committed = true;
        console.log("Committed.");
      } else {
        await client.query("ROLLBACK");
        console.log("Dry run: rolled back. Add --apply --confirm <database> to carry it out.");
      }
      return;
    }

    // The day the books begin. The opening position has no date of its own, so it is posted the
    // day before the shop's first document rather than inside a month it has nothing to do with.
    const earliest = await client.query(
      `SELECT LEAST(
         COALESCE((SELECT MIN(sale_date) FROM sales), CURRENT_DATE),
         COALESCE((SELECT MIN(purchase_date) FROM purchases), CURRENT_DATE),
         COALESCE((SELECT MIN(purchase_date) FROM inventory_batches), CURRENT_DATE)
       ) AS first_document`
    );
    const firstDocument = earliest.rows[0].first_document
      ? new Date(earliest.rows[0].first_document).toISOString().slice(0, 10)
      : null;
    const booksStartDate =
      argumentValue("--books-start") ||
      fromDate ||
      firstDocument ||
      new Date().toISOString().slice(0, 10);
    console.log(`Books from: ${booksStartDate}${firstDocument ? ` (first document ${firstDocument})` : ""}`);
    if (fromDate || toDate) console.log(`Documents : ${fromDate || "the beginning"} to ${toDate || "today"}`);

    const batch = await startBackfillBatch(client, {
      companyId,
      fromDate: fromDate || null,
      toDate: toDate || null,
      notes: apply ? "replay-ledger --apply" : "replay-ledger dry run",
    });
    const result = await replayLedger(client, {
      companyId,
      fromDate: fromDate || null,
      toDate: toDate || null,
      batchId: batch.id,
      booksStartDate,
    });

    console.log("\nDocuments replayed");
    console.log(`  ${pad("", 42)}${padStart("read", 8)}${padStart("posted", 8)}${padStart("already", 9)}${padStart("no money", 10)}${padStart("failed", 8)}`);
    for (const row of result.documents) {
      console.log(
        `  ${pad(row.label, 42)}${padStart(row.read, 8)}${padStart(row.posted, 8)}${padStart(row.replayed, 9)}${padStart(row.nothingToPost, 10)}${padStart(row.failed, 8)}`
      );
    }
    console.log(
      `  ${pad("TOTAL", 42)}${padStart(result.totals.read, 8)}${padStart(result.totals.posted, 8)}${padStart(result.totals.replayed, 9)}${padStart(result.totals.nothingToPost, 10)}${padStart(result.totals.failed, 8)}`
    );

    if (result.totals.failed > 0) {
      console.log("\nDocuments the ledger could not place:");
      for (const row of result.documents) {
        for (const failure of row.errors) {
          console.log(`  ${row.label} #${failure.sourceRef}: ${failure.error}`);
        }
      }
    }

    console.log("\nNot replayed, and why (a count of 0 means the shop has none of these)");
    for (const row of result.unrecoverable) {
      console.log(`  ${pad(row.label, 50)}${padStart(row.unreadable ? "unreadable" : row.count, 11)}`);
      console.log(`    ${row.unreadable ? `could not be counted: ${row.unreadable}` : row.why}`);
    }

    const toDay = toDate || new Date().toISOString().slice(0, 10);
    const asAtRows = await readTrialBalance(client, { companyId, dateTo: toDay });
    const trial = buildTrialBalance(asAtRows);
    const sheet = buildBalanceSheet(asAtRows);
    console.log("\nTrial balance as at " + toDay);
    for (const account of trial.accounts) {
      if (account.debit === 0 && account.credit === 0) continue;
      console.log(`  ${pad(`${account.accountCode} ${account.accountName}`, 46)}${padStart(rupees(account.debit), 16)}${padStart(rupees(account.credit), 16)}`);
    }
    console.log(`  ${pad("TOTAL", 46)}${padStart(rupees(trial.totalDebit), 16)}${padStart(rupees(trial.totalCredit), 16)}`);
    console.log(`  Balanced : ${trial.balanced ? "yes" : `NO, out by ${rupees(trial.difference)}`}`);
    console.log(`  Balance sheet: ${sheet.balanced ? "balances" : `out by ${rupees(sheet.difference)}`}`);

    // The comparison the owner actually reads: each month's ledger figure beside the figure the
    // existing reports have always shown. Per branch, because the operational profit query is
    // branch-scoped and a company-wide ledger figure would not be the same question.
    const branches = await client.query(
      "SELECT id, name FROM branches WHERE company_id = $1 ORDER BY id",
      [companyId]
    );
    for (const branch of branches.rows) {
      const months = monthsBetween(fromDate || booksStartDate, toDay);
      console.log(`\nLedger vs reports, month by month - ${branch.name}`);
      console.log(`  ${pad("month", 10)}${padStart("ledger profit", 18)}${padStart("report profit", 18)}${padStart("difference", 16)}`);
      for (const month of months) {
        const [ledgerRows, operationalTotals] = await Promise.all([
          readTrialBalance(client, { companyId, branchId: branch.id, dateFrom: month.from, dateTo: month.to }),
          client.query(financialTotalsSql(), [month.from, month.to, branch.id]),
        ]);
        const ledgerProfit = buildProfitAndLoss(ledgerRows).netProfit;
        const operationalProfit = profitAndLossFromTotals(operationalTotals.rows[0] || {}).netProfit;
        const [comparison] = compareWithOperational([
          { key: "net_profit", label: "Net profit", ledger: ledgerProfit, operational: operationalProfit },
        ]);
        if (comparison.ledger === 0 && comparison.operational === 0) continue;
        console.log(
          `  ${pad(month.code, 10)}${padStart(rupees(comparison.ledger), 18)}${padStart(rupees(comparison.operational), 18)}${padStart(comparison.agrees ? "-" : rupees(comparison.difference), 16)}`
        );
      }
    }

    await finishBackfillBatch(client, {
      batchId: batch.id,
      status: result.totals.failed > 0 ? "FAILED" : "COMPLETED",
      documentCounts: result.documents,
      unexplained: result.unrecoverable,
    });

    const refusals = [];
    if (result.totals.failed > 0) refusals.push(`${result.totals.failed} documents could not be placed`);
    if (!trial.balanced) refusals.push(`the trial balance is out by ${rupees(trial.difference)}`);

    if (!apply) {
      await client.query("ROLLBACK");
      console.log(`\nDry run: nothing was written. Replay batch would have been #${batch.id}.`);
      if (refusals.length > 0) console.log(`Would refuse --apply: ${refusals.join("; ")}.`);
      else console.log(`Add --apply --confirm ${database} to keep it.`);
      return;
    }
    if (refusals.length > 0) {
      await client.query("ROLLBACK");
      throw new Error(`Refusing to commit: ${refusals.join("; ")}. Nothing was written.`);
    }
    await client.query("COMMIT");
    committed = true;
    console.log(`\nCommitted as replay batch #${batch.id}.`);
    console.log("The posting switch is still off. Turning it on is a separate step, after the owner has read the comparison above.");
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
