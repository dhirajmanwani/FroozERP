import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  MANDI_TAX_EXEMPT_LABEL,
  mandiTaxApplies,
  mandiTaxExemptNote,
  offerMandiTaxChoice,
} from "./mandiTaxChoice.js";

test("the tick can only take tax away, never add it", () => {
  assert.equal(mandiTaxApplies({ ruleApplies: true, exempt: false }), true);
  assert.equal(mandiTaxApplies({ ruleApplies: true, exempt: true }), false, "ticked: off");
  // The important half. A wrong tick can undercharge a tax the shop still owes, which shows in the
  // day's figures; it must never charge a customer something the rules never said to.
  assert.equal(mandiTaxApplies({ ruleApplies: false, exempt: false }), false);
  assert.equal(mandiTaxApplies({ ruleApplies: false, exempt: true }), false);
});

test("anything that is not exactly true is not a decision", () => {
  for (const value of [undefined, null, 0, 1, "", "true", "yes", {}]) {
    assert.equal(mandiTaxApplies({ ruleApplies: value, exempt: false }), false, `${String(value)} is not a rule saying charge`);
    assert.equal(mandiTaxApplies({ ruleApplies: true, exempt: value }), true, `${String(value)} is not a tick`);
  }
  assert.equal(mandiTaxApplies(), false);
});

test("the tick is offered only where the rules would charge", () => {
  // A control that does nothing teaches that the controls on this screen are decoration.
  assert.equal(offerMandiTaxChoice({ ruleApplies: true }), true);
  assert.equal(offerMandiTaxChoice({ ruleApplies: false }), false);
  assert.equal(offerMandiTaxChoice(), false);
});

test("a bill nobody charged tax on says why", () => {
  assert.equal(mandiTaxExemptNote(true), "Mandi tax not charged on this one.");
  assert.equal(mandiTaxExemptNote(false), "");
  assert.equal(mandiTaxExemptNote(), "");
  assert.doesNotMatch(MANDI_TAX_EXEMPT_LABEL, /exempt|override/i, "the label is the shop's words, not the ledger's");
});

test("both screens use the one rule", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const uses = app.match(/mandiTaxApplies\(/g) || [];
  assert.ok(uses.length >= 2, "the bill and the purchase must both go through it, not each reinvent it");
  assert.match(app, /offerMandiTaxChoice\(/);
  assert.match(app, /mandi_tax_exempt/, "and the decision must travel to the cloud");
});

test("the purchase screen's mandi-tax tick is read by the cart that is actually priced", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

  // The defect (owner, 11 Dec 2026: "vo kaam b nhi kr rha"). `purchaseCartSummary` prices every
  // ordinary purchase -- a cart of fruits -- and it computed the mandi tax without ever reading the
  // tick. Only `purchaseSummary`, the one-fruit edit's, honoured it. So ticking the box moved no
  // figure on screen, while the saved bill did lose the tax: the screen and the bill disagreed.
  const cart = app.slice(app.indexOf("const purchaseCartSummary = useMemo"), app.indexOf("const purchaseRebateDecision"));
  assert.match(cart, /const cartMandiTaxCharged = mandiTaxApplies\(\{ ruleApplies: mandiTaxRuleApplies, exempt: purchaseMandiTaxOff \}\)/);
  assert.match(cart, /const mandiTaxAmount = !cartMandiTaxCharged \? 0 :/);
  assert.match(cart, /mandiTaxPercent: cartMandiTaxCharged \? "Mixed" : 0,/, "the rate shown follows the tick too");
  // And the rule is judged over the fruits on the bill, not over whichever product is picked in the
  // add-item form, which is what decided whether the box appeared at all.
  assert.match(cart, /const mandiTaxRuleApplies = items\.some\(\(item\) => \{/);

  // One name for "the summary on screen", so the tick, the totals and the rebate cannot be read
  // from different ones.
  assert.match(app, /const activePurchaseSummary = editingPurchaseId && !completionLines \? purchaseSummary : purchaseCartSummary;/);
  assert.match(app, /offerMandiTaxChoice\(\{ ruleApplies: activePurchaseSummary\.mandiTaxRuleApplies \}\)/);
  assert.doesNotMatch(app, /offerMandiTaxChoice\(\{ ruleApplies: purchaseSummary\.mandiTaxRuleApplies \}\)/,
    "the box must not be offered on the strength of the one-fruit summary");
  assert.doesNotMatch(app, /summary=\{editingPurchaseId && !completionLines \? purchaseSummary : purchaseCartSummary\}/,
    "the ternary is spelled once, not at every call site");
});

test("the purchase screen's mandi-tax tick has its own line, not a money row", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");

  // It used to sit between "Freight (₹)" and "Labour (₹)", breaking a line of three amounts in
  // half (owner: "bht messy tarike se lagaya he"). The three money boxes are now together.
  const row = app.slice(app.indexOf('<Field label="Freight (₹)">'), app.indexOf('<OtherChargesPanel'));
  assert.ok(row.indexOf('label="Labour (₹)"') < row.indexOf("offerMandiTaxChoice"),
    "Freight, Labour and Other come first, and the tick after them");
  assert.match(app, /<div className="bill-field-row bill-mandi-tax-row">/);
  // Its own flex line, and the grid rules that would have mangled a checkbox now spare it.
  assert.match(css, /\.bill-mandi-tax-row \{[^}]*display: flex;/);
  assert.match(css, /\.bill-field-row label:not\(\.check-field\),/);
  assert.match(css, /\.bill-field-row input:not\(\[type="checkbox"\]\),/);
  // Ticked, the row says what it did, where the figures are.
  assert.match(app, /\{purchaseMandiTaxOff && <small className="cell-note">\{mandiTaxExemptNote\(true\)\}<\/small>\}/);
});
