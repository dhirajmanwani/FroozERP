import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  OFFLINE_REPORT_NOTE,
  buildLocalOnlyReportsData,
  reportFlagsAfterServerLoad,
  resolveReportAvailability,
  shouldReloadReportsOnReconnect,
} from "./reportCenterOffline.js";

const cloudState = {
  salesReport: [{ total_sales: 9000 }],
  purchaseReport: [{ id: 1 }],
  paymentReport: [{ payment_amount: 50 }],
  profitLoss: { net_profit: 1234 },
  balanceSheet: { assets: 1 },
  cashBookReport: { rows: [{}], opening_cash: 100 },
  salesHistoryReport: [{ id: "old" }],
  stockReport: [],
  stockLotReport: [],
  inventoryLoadState: "idle",
  dateFrom: "2026-09-01",
  dateTo: "2026-09-01",
};

test("a local-only load keeps no cloud figure under the new period", () => {
  const next = buildLocalOnlyReportsData(cloudState, {
    salesRows: [{ id: "local-1" }],
    stockReport: [{ product_id: "p" }],
    stockLotReport: [{ id: "l" }],
    dateFrom: "2026-10-07",
    dateTo: "2026-10-07",
  });
  assert.deepEqual(next.salesReport, []);
  assert.deepEqual(next.purchaseReport, []);
  assert.deepEqual(next.paymentReport, []);
  assert.deepEqual(next.profitLoss, {});
  assert.deepEqual(next.balanceSheet, {});
  assert.deepEqual(next.cashBookReport, {});
  assert.deepEqual(next.salesHistoryReport, [{ id: "local-1" }]);
  assert.deepEqual(next.stockReport, [{ product_id: "p" }]);
  assert.equal(next.offlineUnavailable, true);
  assert.equal(next.dateFrom, "2026-10-07");
});

test("a failed local sales read is an error on Sales History, not an empty day", () => {
  const next = buildLocalOnlyReportsData(cloudState, { salesError: "database is locked" });
  assert.deepEqual(next.salesHistoryReport, []);
  const availability = resolveReportAvailability("salesHistory", next);
  assert.equal(availability.available, false);
  assert.equal(availability.tone, "error");
  assert.match(availability.message, /database is locked/);
});

test("offline, server-computed reports say so; local ones and order reports do not", () => {
  const offline = buildLocalOnlyReportsData(cloudState, {});
  for (const id of ["profitLoss", "cashBook", "paymentReport", "salesByDate", "balanceSheet"]) {
    const availability = resolveReportAvailability(id, offline);
    assert.equal(availability.available, false, id);
    assert.equal(availability.message, OFFLINE_REPORT_NOTE);
  }
  for (const id of ["salesHistory", "stockInventory", "lotWiseStock"]) {
    assert.equal(resolveReportAvailability(id, offline).available, true, id);
  }
  assert.equal(resolveReportAvailability("ordersByDate", offline, { selfContained: ["ordersByDate"] }).available, true);
  assert.equal(resolveReportAvailability("profitLoss", { offlineUnavailable: false }).available, true);
});

test("App uses the builder offline and clears the flag when the server answers", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /\.\.\.buildLocalOnlyReportsData\(current, \{/);
  assert.doesNotMatch(app, /listLocalPosSales\(\)\.catch\(\(\) => \[\]\)/);
  assert.match(app, /\.\.\.reportFlagsAfterServerLoad\(current, \{\n\s+summaryFailed,/);
  assert.match(app, /const reportAvailability = resolveReportAvailability\(selectedReport, data/);
});

test("back online, the offline flag goes even when the first summary request fails", () => {
  const offline = buildLocalOnlyReportsData(cloudState, {});
  const failed = { ...offline, ...reportFlagsAfterServerLoad(offline, { summaryFailed: true, summaryError: "502 Bad Gateway" }) };
  assert.equal(failed.offlineUnavailable, false);
  assert.equal(failed.serverReportsError, "502 Bad Gateway");
  // The blanked server reports now say the load failed, not "offline" and not "no records".
  const availability = resolveReportAvailability("profitLoss", failed);
  assert.equal(availability.available, false);
  assert.notEqual(availability.message, OFFLINE_REPORT_NOTE);
  assert.match(availability.message, /502 Bad Gateway/);
  // Local reports are unaffected by the server's failure.
  assert.equal(resolveReportAvailability("stockInventory", failed).available, true);

  const noMessage = reportFlagsAfterServerLoad(offline, { summaryFailed: true });
  assert.equal(noMessage.serverReportsError, "no answer from the server");

  // A retry that succeeds clears the error.
  assert.deepEqual(reportFlagsAfterServerLoad(failed, { summaryFailed: false }), { offlineUnavailable: false, serverReportsError: "" });
  // A failed summary over real cloud figures keeps them and raises nothing new.
  assert.deepEqual(reportFlagsAfterServerLoad(cloudState, { summaryFailed: true, summaryError: "x" }), { offlineUnavailable: false, serverReportsError: "" });
  // Going offline again resets the server error: offline says offline.
  assert.equal(buildLocalOnlyReportsData(failed, {}).serverReportsError, "");
});

test("a reconnect reloads Report Center only while it still shows the offline blanks", () => {
  assert.equal(shouldReloadReportsOnReconnect({ offlineUnavailable: true, online: true }), true);
  assert.equal(shouldReloadReportsOnReconnect({ offlineUnavailable: true, online: false }), false);
  assert.equal(shouldReloadReportsOnReconnect({ offlineUnavailable: false, online: true }), false);
  assert.equal(shouldReloadReportsOnReconnect({ offlineUnavailable: "true", online: true }), false);
  assert.equal(shouldReloadReportsOnReconnect(), false);

  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const effect = app.slice(app.indexOf("const reportsConnectivityOnline ="), app.indexOf("const loadExpenses = async"));
  assert.match(effect, /!offlineMode/);
  assert.match(effect, /!isLocalOnlyConnectivitySelected\(\)/, "Local Only never counts as online");
  assert.match(effect, /shouldReloadReportsOnReconnect\(\{ offlineUnavailable: reportsData\.offlineUnavailable === true, online: reportsConnectivityOnline \}\)/);
  assert.match(effect, /loadReports\(\)\.catch\(/);
});

test("offline Sales History reads every bill in the period, not the newest 200", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const local = app.slice(app.indexOf("if (tauriRuntime && (offlineMode || readConnectivityMode() === CONNECTIVITY_MODES.LOCAL_ONLY))"), app.indexOf("const reportRequests = ["));
  assert.match(local, /localRows = await listLocalPosSalesBetween\(normalizedParams\.date_from, normalizedParams\.date_to\);/);
  assert.doesNotMatch(local, /listLocalPosSales\(\)/);
});

test("a balance sheet the server could not work out is an error, never a sheet of zeroes (UI-9)", async () => {
  const { BALANCE_SHEET_UNAVAILABLE_NOTE } = await import("./reportCenterOffline.js");
  const failed = resolveReportAvailability("balanceSheet", { balanceSheet: { unavailable: true, cash: 0 } });
  assert.deepEqual(failed, { available: false, tone: "error", message: BALANCE_SHEET_UNAVAILABLE_NOTE });
  assert.deepEqual(resolveReportAvailability("balanceSheet", { balanceSheet: { unavailable: false, asAtDate: "2026-10-25" } }), { available: true });
  // Only the balance sheet is held back; the other reports from the same load still show.
  assert.deepEqual(resolveReportAvailability("profitLoss", { balanceSheet: { unavailable: true } }), { available: true });
});

test("a cash book that failed to load is an error, never a book of ₹0.00", () => {
  const verdict = resolveReportAvailability("cashBook", { cashBookLoadError: "Network Error." });
  assert.equal(verdict.available, false);
  assert.equal(verdict.tone, "error");
  assert.equal(verdict.message, "The cash book could not be loaded from the server: Network Error. Refresh to try again.");
  assert.equal(resolveReportAvailability("cashBook", { cashBookLoadError: "" }).available, true);
  // Only the cash book is affected.
  assert.equal(resolveReportAvailability("profitLoss", { cashBookLoadError: "x" }).available, true);
});

test("a report whose server section failed says so, never shows zero (5 Dec 2026)", () => {
  const data = { failedSections: ["profitLoss", "expenseReport"], profitLoss: {}, expenseReport: [] };
  const pnl = resolveReportAvailability("profitLoss", data);
  assert.equal(pnl.available, false);
  assert.equal(pnl.tone, "error");
  assert.equal(resolveReportAvailability("salesByDate", data).available, false, "Sales by Date reads the expenses too");
  assert.equal(resolveReportAvailability("returnHistory", data).available, true, "other reports are unaffected");
  assert.equal(resolveReportAvailability("profitLoss", { failedSections: [] }).available, true);
  const server = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.match(server, /failedSections: failedSectionIndexes\.map\(\(index\) => REPORT_SUMMARY_SECTIONS\[index\]/);
});
