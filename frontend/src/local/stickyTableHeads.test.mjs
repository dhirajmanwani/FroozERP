import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PINNED_BARS, bodyHasDataRows, headShift, installStickyTableHeads, isNestedTable } from "./stickyTableHeads.js";

test("a heading still on screen below the top bar is not moved", () => {
  assert.equal(headShift({ naturalTop: 300, headHeight: 40, stickTop: 77, boxBottom: 900 }), 0);
});

test("a heading scrolled up under the top bar is moved down to sit just under it", () => {
  // The table's top is 500px above the top bar's bottom edge.
  assert.equal(headShift({ naturalTop: -423, headHeight: 40, stickTop: 77, boxBottom: 900 }), 500);
});

test("the heading stops at the table's end instead of running past it", () => {
  // The table ends at 100, above where the heading would sit (77 to 117): it rides up with the end.
  assert.equal(headShift({ naturalTop: -600, headHeight: 40, stickTop: 77, boxBottom: 100 }), 660);
  assert.equal(-600 + 660 + 40, 100);
});

test("a table scrolled right off the top leaves its heading where it was", () => {
  assert.equal(headShift({ naturalTop: -2000, headHeight: 40, stickTop: 77, boxBottom: -1960 }), 0);
});

test("unknown sizes never move anything", () => {
  assert.equal(headShift({ naturalTop: Number.NaN, headHeight: 40, stickTop: 77, boxBottom: 900 }), 0);
  assert.equal(headShift({}), 0);
});

test("headings sit under the top bar, the bill tabs and Stock Inventory's pinned filters", () => {
  for (const bar of [".topbar", ".pos-bill-tabs", ".sticky-report-filters"]) assert.ok(PINNED_BARS.includes(bar), bar);
});

test("a table holding only a message row (or nothing) keeps its heading in place", () => {
  const row = (...spans) => ({ cells: spans.map((colSpan) => ({ colSpan })) });
  assert.equal(bodyHasDataRows(null), false);
  assert.equal(bodyHasDataRows({ rows: [] }), false);
  assert.equal(bodyHasDataRows({ rows: [row(6)] }), false);
  assert.equal(bodyHasDataRows({ rows: [row(1, 1, 1)] }), true);
  // A drill-down row spans every column but sits among real rows.
  assert.equal(bodyHasDataRows({ rows: [row(1, 1), row(2)] }), true);
  // A one-column table's rows are data.
  assert.equal(bodyHasDataRows({ rows: [row(1)] }), true);
});

test("without a page there is nothing to install", () => {
  const stop = installStickyTableHeads(null, null);
  assert.equal(typeof stop, "function");
  stop();
});

test("App installs it once, and print and PDF ignore the move", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /useEffect\(\(\) => installStickyTableHeads\(document, window\), \[\]\);/);
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\.table-wrap > table > thead th \{\n[^}]*background-color: var\(--card\);\n  transform: translateY\(var\(--head-shift, 0px\)\);/);
  assert.match(css, /@media print \{\n  \.table-wrap > table > thead th \{\n    transform: none !important;/);
  assert.match(css, /\.pdf-export-mode \.table-wrap > table > thead th \{\n  transform: none !important;/);
});

test("a table drawn inside another table's row keeps its heading still", () => {
  // Stock Inventory's lots under a product, Sales History's items under a bill.
  const nested = { parentElement: { closest: (selector) => (selector === "table" ? {} : null) } };
  const topLevel = { parentElement: { closest: () => null } };
  assert.equal(isNestedTable(nested), true);
  assert.equal(isNestedTable(topLevel), false);
  assert.equal(isNestedTable(null), false);
  assert.equal(isNestedTable({}), false);
});

test("a nested table starts from no shift of its own, so it cannot inherit the outer table's", () => {
  // `--head-shift` is inherited, and before 29 Dec 2026 the lot table took the product table's
  // shift: its column names landed on a lot row, with an empty band where they belong.
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\.table-wrap \{\n(?:[^}]*\n)?  --head-shift: 0px;/);
});

test("a table inside a row wraps instead of pushing the table it sits in sideways", () => {
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\.sales-history-drilldown-row \.table-wrap :is\(th, td\) \{\n  white-space: normal;/);
});

test("the lot table under a product leaves out the product's own name", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /compactLotColumns = \(\{ underProduct = false \} = \{\}\) => \[\.\.\.\(underProduct \? \[\] : \["Product"\]\)/);
  assert.match(app, /renderCompactLotRows\(product\.visible_lots, \{ underProduct: true \}\)/);
});
