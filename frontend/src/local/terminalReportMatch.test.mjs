import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  REPORT_ROLES,
  detectDelimiter,
  detectReportColumns,
  matchTerminalPayments,
  normalizeReference,
  readAmount,
  readDateKey,
  readMinuteOfDay,
  readTerminalReport,
  splitDelimitedLine,
  terminalMatchSummary,
} from "./terminalReportMatch.js";

test("a quoted field may hold the delimiter, and the delimiter is found from the heading line", () => {
  assert.equal(detectDelimiter("Date,Amount,RRN"), ",");
  assert.equal(detectDelimiter("Date\tAmount\tRRN"), "\t");
  assert.deepEqual(splitDelimitedLine('22/12/2026,"1,250.00",AB12345678', ","), ["22/12/2026", "1,250.00", "AB12345678"]);
  assert.deepEqual(splitDelimitedLine('a,"say ""hi""",b', ","), ["a", 'say "hi"', "b"]);
});

test("headings are matched however they are written", () => {
  const columns = detectReportColumns(["Txn Date", "TXN_TIME", "Transaction Amount", "RRN", "Payment Mode", "Status", "TID"]);
  assert.equal(columns[REPORT_ROLES.DATE], 0);
  assert.equal(columns[REPORT_ROLES.TIME], 1);
  assert.equal(columns[REPORT_ROLES.AMOUNT], 2);
  assert.equal(columns[REPORT_ROLES.REFERENCE], 3);
  assert.equal(columns[REPORT_ROLES.MODE], 4);
  assert.equal(columns[REPORT_ROLES.STATUS], 5);
  assert.equal(columns[REPORT_ROLES.TERMINAL], 6);
});

test("an amount nobody wrote is null, never zero", () => {
  assert.equal(readAmount("₹1,250.00"), 1250);
  assert.equal(readAmount("1250"), 1250);
  assert.equal(readAmount("(100.50)"), -100.5);
  assert.equal(readAmount("-100.50"), -100.5);
  assert.equal(readAmount(""), null);
  assert.equal(readAmount("NA"), null);
  assert.equal(readAmount(null), null);
});

test("dates are read day-first, as every Indian report writes them", () => {
  assert.equal(readDateKey("22/12/2026"), "2026-12-22");
  assert.equal(readDateKey("22-12-26"), "2026-12-22");
  assert.equal(readDateKey("2026-12-22 14:35:02"), "2026-12-22");
  assert.equal(readDateKey("not a date"), "");
});

test("times are read in both 24-hour and AM/PM form", () => {
  assert.equal(readMinuteOfDay("14:35"), 875);
  assert.equal(readMinuteOfDay("02:35 PM"), 875);
  assert.equal(readMinuteOfDay("12:05 AM"), 5);
  assert.equal(readMinuteOfDay("22/12/2026 09:00:11"), 540);
  assert.equal(readMinuteOfDay("rubbish"), null);
});

test("a short reference is not a reference", () => {
  assert.equal(normalizeReference("ab-12 3456"), "AB123456");
  assert.equal(normalizeReference("123"), "", "too short to tell two payments apart");
});

test("a report with no amount column is refused, and says why", () => {
  const read = readTerminalReport("Date,RRN\n22/12/2026,AB12345678");
  assert.equal(read.ok, false);
  assert.match(read.problem, /amount column/);
  assert.equal(read.rows.length, 0);
});

test("a line whose amount cannot be read is counted, never dropped in silence", () => {
  const read = readTerminalReport([
    "Txn Date,Txn Time,Amount,RRN,Status",
    "22/12/2026,10:05,500.00,AB12345678,SUCCESS",
    "22/12/2026,10:06,,CD23456789,SUCCESS",
    "22/12/2026,10:07,250,EF34567890,FAILED",
  ].join("\n"));
  assert.equal(read.ok, true);
  assert.equal(read.rows.length, 2);
  assert.equal(read.unreadable, 1);
  assert.equal(read.rows[0].minute, 605);
  assert.equal(read.rows[1].failed, true, "a declined entry is marked");
});

test("a reference matches before an amount does, and each side is used once", () => {
  const report = readTerminalReport([
    "Date,Time,Amount,RRN,Status",
    "22/12/2026,10:00,500.00,AB12345678,SUCCESS",
    "22/12/2026,10:30,500.00,CD23456789,SUCCESS",
    "22/12/2026,11:00,700.00,EF34567890,SUCCESS",
  ].join("\n"));
  const result = matchTerminalPayments({
    reportRows: report.rows,
    appPayments: [
      { billNo: "221226-002", amount: 500, reference: "CD23456789", minute: 10 * 60 + 29 },
      { billNo: "221226-001", amount: 500, reference: "", minute: 10 * 60 + 2 },
    ],
  });
  assert.equal(result.matched.length, 2);
  const byHow = Object.fromEntries(result.matched.map((entry) => [entry.app.billNo, entry.how]));
  assert.equal(byHow["221226-002"], "reference");
  assert.equal(byHow["221226-001"], "amount");
  assert.equal(result.onlyInMachine.length, 1);
  assert.equal(result.onlyInMachine[0].amount, 700);
  assert.equal(result.onlyInApp.length, 0);
  assert.equal(result.totals.onlyInMachine, 700);
  assert.equal(result.totals.matched, 1000);
});

test("two bills of the same amount take the machine entry nearest their own time", () => {
  const result = matchTerminalPayments({
    reportRows: [{ amount: 500, minute: 600, reference: "" }],
    appPayments: [
      { billNo: "far", amount: 500, minute: 615 },
      { billNo: "near", amount: 500, minute: 601 },
    ],
  });
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].app.billNo, "near");
  assert.equal(result.onlyInApp.length, 1);
  assert.equal(result.onlyInApp[0].billNo, "far");
});

test("a payment outside the time window is not matched by its amount alone", () => {
  const result = matchTerminalPayments({
    reportRows: [{ amount: 500, minute: 600, reference: "" }],
    appPayments: [{ billNo: "hours later", amount: 500, minute: 900 }],
    windowMinutes: 20,
  });
  assert.equal(result.matched.length, 0);
  assert.equal(result.onlyInMachine.length, 1);
  assert.equal(result.onlyInApp.length, 1);
});

test("a failed machine entry is set apart, neither a match nor a hole", () => {
  const result = matchTerminalPayments({
    reportRows: [{ amount: 500, minute: 600, failed: true }],
    appPayments: [],
  });
  assert.equal(result.failed.length, 1);
  assert.equal(result.onlyInMachine.length, 0);
  assert.equal(result.totals.machine, 0, "a payment that failed never reached the shop");
  assert.equal(result.totals.failed, 500);
});

test("the summary says the day agrees only when it does", () => {
  const agreeing = matchTerminalPayments({
    reportRows: [{ amount: 500, minute: 600, reference: "AB12345678" }],
    appPayments: [{ billNo: "1", amount: 500, reference: "AB12345678", minute: 600 }],
  });
  assert.match(terminalMatchSummary(agreeing), /The day agrees/);
  assert.ok(!/The day agrees/.test(terminalMatchSummary(agreeing, { unreadable: 1 })), "unread lines mean nobody can say it agrees");
  const off = matchTerminalPayments({ reportRows: [{ amount: 500, minute: 600 }], appPayments: [] });
  assert.match(terminalMatchSummary(off), /no bill here/);
});

test("the Cash Drawer screen hosts the milan card and reads the day from the server", () => {
  const source = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /function MachineMatchCard\(/);
  assert.match(source, /<MachineMatchCard \/>/, "it sits with the drawer, the settlements and the bank");
  assert.match(source, /\/reports\/terminal-payments/, "the app's own side of the day comes from the server");
  assert.match(source, /matchTerminalPayments\(\{ reportRows/, "and the two are matched here");
  // A failed read must not leave an empty list standing in for "the shop took nothing".
  assert.match(source, /setPayments\(null\);\s*\n\s*setLoadState\(\{ status: "failed"/);
});
