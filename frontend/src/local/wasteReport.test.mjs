import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { WASTE_VIEWS, WASTE_VIEW_HEADERS, wasteMonthLabel, wasteReportRows, wasteReportTotals, wasteView } from "./wasteReport.js";

// As the server sends them: one row per day and type, and one per product (most quantity first).
const dayRows = [
  { waste_date: "2026-12-02", waste_type: "DAMAGED", entry_count: "2", waste_quantity: "3.5", waste_cost: "140" },
  { waste_date: "2026-12-01", waste_type: "DAMAGED", entry_count: "1", waste_quantity: "1", waste_cost: "40.10" },
  { waste_date: "2026-12-01", waste_type: "EXPIRED", entry_count: "1", waste_quantity: "2", waste_cost: "60" },
  { waste_date: "2026-11-30", waste_type: "DAMAGED", entry_count: "3", waste_quantity: "4", waste_cost: "100" },
];
const productRows = [
  { product_name: "Banana", unit: "DOZEN", waste_quantity: "9", waste_cost: "90" },
  { product_name: "Apple", unit: "KG", waste_quantity: "2", waste_cost: "250" },
  { product_name: "Kiwi", unit: "BOX", waste_quantity: "1", waste_cost: null },
];

test("three ways to look at waste, each with its own columns", () => {
  assert.deepEqual(WASTE_VIEWS.map((view) => view.label), ["By day", "By month", "By product"]);
  assert.deepEqual(WASTE_VIEW_HEADERS.MONTH, ["Month", "Type", "Entries", "Quantity", "Cost"]);
  assert.equal(wasteView("PRODUCT"), "PRODUCT");
  assert.equal(wasteView("weekly"), "DAY");
});

test("by day keeps the server's rows, with the screen's own day key", () => {
  const rows = wasteReportRows("DAY", { dayRows, dateOf: (value) => (value === "2026-12-02" ? "2026-12-03" : String(value)) });
  assert.equal(rows.length, 4);
  assert.equal(rows[0].day, "2026-12-03");
  assert.equal(rows[0].waste_cost, 140);
});

test("by month really groups by month and type, newest month first", () => {
  const rows = wasteReportRows("MONTH", { dayRows });
  assert.deepEqual(rows.map((row) => [row.month_label, row.waste_type, row.entry_count, row.waste_quantity, row.waste_cost]), [
    ["Dec 2026", "DAMAGED", 3, 4.5, 180.1],
    ["Dec 2026", "EXPIRED", 1, 2, 60],
    ["Nov 2026", "DAMAGED", 3, 4, 100],
  ]);
});

test("an unknown cost stays unknown in a month and in the total, never 0", () => {
  const rows = wasteReportRows("MONTH", { dayRows: [...dayRows, { waste_date: "2026-12-03", waste_type: "DAMAGED", entry_count: 1, waste_quantity: 1, waste_cost: null }] });
  assert.equal(rows[0].waste_cost, null);
  assert.equal(wasteReportTotals(rows).cost, null);
  assert.equal(wasteReportTotals(wasteReportRows("DAY", { dayRows })).cost, 340.1);
});

test("by product lists the costliest loss first; one of unknown cost goes last", () => {
  const rows = wasteReportRows("PRODUCT", { productRows });
  assert.deepEqual(rows.map((row) => row.product_name), ["Apple", "Banana", "Kiwi"]);
  const totals = wasteReportTotals(rows.slice(0, 2));
  assert.deepEqual(totals, { cost: 340, quantity: 11, entries: 0 });
});

test("month labels", () => {
  assert.equal(wasteMonthLabel("2026-01"), "Jan 2026");
  assert.equal(wasteMonthLabel(""), "");
  assert.equal(wasteMonthLabel("2026-13"), "2026-13");
  assert.deepEqual(wasteReportRows("DAY"), []);
});

test("App.jsx: one Waste report in the menu, with the view choice beside the dates", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /id: "waste", title: "Waste Management", icon: "alert", description: "[^"]+", reports: \["wasteReport"\] \}/);
  assert.doesNotMatch(app, /\bdailyWaste: \{|monthlyWaste: \{\n|productWiseWaste: \{|mostWastedProducts: \{\n|wasteCost: \{/);
  assert.match(app, /wasteReportRows\(wasteViewChoice, \{ dayRows: filterRows\(data\.wasteReport\), productRows: filterRows\(data\.wasteProductReport\), dateOf: toDateKey \}\)/);
  assert.match(app, /WASTE_VIEWS\.map/);
});
