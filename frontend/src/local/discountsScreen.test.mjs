// Discounts screen (4 Dec 2026, owner: "teeno ek baar check kro, aur badhiya banao"). The three
// panels live in App.jsx, so these pin the wiring by its source text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));

test("each Discounts tab says how many POS gives now, and nothing until its list has loaded", () => {
  const module = slice("function DiscountManagementModule(", "function ProductSlabsPanel(");
  assert.match(module, /onCount=\{countFor\.BILL\}/);
  assert.match(module, /onCount=\{countFor\.PRODUCT\}/);
  assert.match(module, /onCount=\{countFor\.LOT\}/);
  assert.match(module, /Number\.isInteger\(counts\[item\.id\]\)/, "no number rather than a wrong 0");
  const lot = slice("function LotDiscountsPanel(", "\nfunction ");
  assert.match(lot, /load\.status === "ready" \?/);
  const bill = slice("function BillTotalDiscountPanel(", "\nfunction ");
  assert.match(bill, /enabled \? rules\.filter\(\(rule\) => rule\.active !== false\)\.length : 0/, "main switch off: POS gives none");
});

test("a bill-total discount can be switched off from its row, like a product's offer", () => {
  const bill = slice("function BillTotalDiscountPanel(", "\nfunction ");
  assert.match(bill, /const switchRule = async \(rule\) =>/);
  assert.match(bill, /onClick=\{\(\) => switchRule\(rule\)\}/);
  assert.match(bill, /slab-item-editing/);
});
