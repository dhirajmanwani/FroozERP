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
