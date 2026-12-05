import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mandiTaxDateKey, productCategoryUntaxed, salesMandiTaxInEffect, taxableBillFigures } from "./salesMandiTax.js";
import { describeMandiTaxPanel } from "./posCheckout.js";

const require = createRequire(import.meta.url);
const server = require("../../../backend/salesMandiTax.js");

test("a bill dated before the effective date carries no Mandi Tax", () => {
  assert.equal(salesMandiTaxInEffect({ effectiveDate: "2026-12-10", billDate: "2026-12-09" }), false);
  assert.equal(salesMandiTaxInEffect({ effectiveDate: "2026-12-10", billDate: "2026-12-10" }), true);
  assert.equal(salesMandiTaxInEffect({ effectiveDate: "2026-12-10T00:00:00.000Z", billDate: "2026-12-11T09:30" }), true);
});

test("no effective date means in force, as before", () => {
  assert.equal(salesMandiTaxInEffect({ effectiveDate: null, billDate: "2026-01-01" }), true);
  assert.equal(salesMandiTaxInEffect({ effectiveDate: "", billDate: "2026-01-01" }), true);
  assert.equal(salesMandiTaxInEffect(), true);
});

test("a Date reads as its own calendar day", () => {
  assert.equal(mandiTaxDateKey(new Date(2026, 11, 5)), "2026-12-05");
  assert.equal(mandiTaxDateKey("not a date"), "");
});

test("POS and the server decide the same", () => {
  const cases = [
    { effectiveDate: "2026-12-10", billDate: "2026-12-09" },
    { effectiveDate: "2026-12-10", billDate: "2026-12-10" },
    { effectiveDate: null, billDate: "2026-12-09" },
    { effectiveDate: "2026-12-10", billDate: "" },
  ];
  for (const input of cases) assert.equal(server.salesMandiTaxInEffect(input), salesMandiTaxInEffect(input), JSON.stringify(input));
});

test("POS says when the tax starts instead of Not Applicable", () => {
  const panel = describeMandiTaxPanel({ scope: "ALL_CUSTOMERS", enabled: true, percent: 1, registered: false, appliedRate: 0, startsOn: "10-12-2026" });
  assert.equal(panel.badge, "Starts 10-12-2026");
  assert.equal(panel.notYet, true);
  const applied = describeMandiTaxPanel({ scope: "ALL_CUSTOMERS", enabled: true, percent: 1, appliedRate: 1 });
  assert.equal(applied.badge, "Applied");
});

test("the server, POS and the sale editor all read the effective date", () => {
  const source = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.match(source, /salesMandiTaxRules\.salesMandiTaxInEffect\(\{ effectiveDate: config\?\.effectiveDate, billDate \}\)/);
  assert.match(source, /config: salesMandiTaxConfig,\n\s+billDate: transactionDate,/);
  assert.match(source, /config: salesMandiTaxConfig,\n\s+billDate,\n/);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.equal((app.match(/salesMandiTaxInEffect\(\{ effectiveDate: paymentSettings\.sales_mandi_tax_effective_date, billDate/g) || []).length, 3);
});

const juice = { id: 7, global_id: "category-juice", category_name: "Juice" };
const lines = [
  { gross: 200, discount: 20, product: { id: 1, category_id: "category-fruit", category_name: "Fruit" } },
  { gross: 100, discount: 0, product: { id: 2, category_id: "category-juice", category_name: "Juice" } },
];

test("with every category ticked the bill's own figures are used, unchanged", () => {
  assert.deepEqual(taxableBillFigures({ gross: 300, itemDiscount: 20, invoiceDiscount: 28, lines, excluded: [] }), { gross: 300, subtotalAfterItems: 280, invoiceDiscount: 28 });
});

test("an unticked category's lines carry no tax; the bill discount is shared by value", () => {
  // Taxed: fruit 200 - 20 = 180 of 280 after item discounts, so 180/280 of the ₹28 bill discount.
  assert.deepEqual(taxableBillFigures({ gross: 300, itemDiscount: 20, invoiceDiscount: 28, lines, excluded: [juice] }), { gross: 200, subtotalAfterItems: 180, invoiceDiscount: 18 });
});

test("a product matches its category by row id, global id or name", () => {
  assert.equal(productCategoryUntaxed({ category_id: 7 }, [juice]), true);
  assert.equal(productCategoryUntaxed({ category_id: "category-juice" }, [juice]), true);
  assert.equal(productCategoryUntaxed({ category: " juice " }, [juice]), true);
  assert.equal(productCategoryUntaxed({ category_id: 8, category: "Fruit" }, [juice]), false);
  assert.equal(productCategoryUntaxed(null, [juice]), false);
});

test("every category unticked leaves nothing to tax", () => {
  const fruit = { id: 1, global_id: "category-fruit", category_name: "Fruit" };
  assert.deepEqual(taxableBillFigures({ gross: 300, itemDiscount: 20, invoiceDiscount: 28, lines, excluded: [juice, fruit] }), { gross: 0, subtotalAfterItems: 0, invoiceDiscount: 0 });
});

test("POS and the server work out the same taxed figures", () => {
  for (const excluded of [[], [juice], [{ id: 99, category_name: "Nothing" }]]) {
    const input = { gross: 300, itemDiscount: 20, invoiceDiscount: 28, lines, excluded };
    assert.deepEqual(server.taxableBillFigures(input), taxableBillFigures(input));
  }
});

test("the old Fruit-only dropdown is gone; the ticks are saved, sent to POS and used on every bill", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /Fruit Products Only/);
  assert.match(app, /Mandi Tax applies to these categories/);
  assert.equal((app.match(/excluded: paymentSettings\.sales_mandi_tax_excluded_categories,/g) || []).length, 2);
  const source = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.match(source, /sales_mandi_tax_excluded_categories: await loadMandiTaxExcludedCategories\(pool,/);
  assert.equal((source.match(/lines: invoiceItems\.map\(\(item\) => \(\{ gross: item\.grossAmount, discount: item\.discountAmount, product: item\.product \}\)\),/g) || []).length, 2);
  assert.match(source, /sales_mandi_tax_excluded_category_ids = COALESCE\(\$14::jsonb, sales_mandi_tax_excluded_category_ids\)/);
});
