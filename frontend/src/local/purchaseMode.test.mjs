import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CASH_PURCHASE_NOTE,
  DEFAULT_PURCHASE_MODE,
  PURCHASE_MODES,
  isCashPurchase,
  mandiTaxExemptForMode,
  offerMandiTaxTickForMode,
  paymentChoicesForMode,
  paymentTypeForMode,
  purchaseModeAllowsMandiTax,
  purchaseModeRefusal,
  readPurchaseMode,
} from "./purchaseMode.js";
import { PURCHASE_PAYMENT_CHOICES } from "./purchaseEntryChoices.js";

test("there are two ways maal is bought, and each says what it means", () => {
  // Dhiraj, 27 Dec 2026: "do tarike se maal liya jata he. One on credit and other on cash."
  assert.deepEqual(PURCHASE_MODES.map((mode) => mode.value), ["CREDIT", "CASH"]);
  for (const mode of PURCHASE_MODES) {
    assert.ok(mode.title.length > 0 && mode.help.length > 0, `${mode.value} must say what it means`);
  }
  assert.match(PURCHASE_MODES[1].help, /no mandi tax/i, "the cash card must say the thing that matters about it");
});

test("anything unrecognised is the mandi's credit, because that is what every old bill was", () => {
  assert.equal(DEFAULT_PURCHASE_MODE, "CREDIT");
  for (const value of [undefined, null, "", "   ", "cash purchase", 0, 1, {}, "CREDITED"]) {
    assert.equal(readPurchaseMode(value), "CREDIT", String(value));
  }
  // A bill saved before this question existed has a NULL column, and must read exactly as it was.
  assert.equal(readPurchaseMode(null), "CREDIT");
  assert.equal(readPurchaseMode("cash"), "CASH", "the spelling in the column may be either case");
  assert.equal(readPurchaseMode(" CASH "), "CASH");
  assert.equal(isCashPurchase("CASH"), true);
  assert.equal(isCashPurchase(undefined), false);
});

test("a cash purchase can carry no mandi tax, whatever the box says", () => {
  // "cash mode mtlb usi time maal kharid liya. Isme koi tax nhi."
  assert.equal(purchaseModeAllowsMandiTax("CASH"), false);
  assert.equal(purchaseModeAllowsMandiTax("CREDIT"), true);

  // Exempt because of what it is, not because anyone ticked anything.
  assert.equal(mandiTaxExemptForMode("CASH", false), true);
  assert.equal(mandiTaxExemptForMode("CASH", true), true);
  // A credit purchase keeps the person's own answer, both ways.
  assert.equal(mandiTaxExemptForMode("CREDIT", false), false);
  assert.equal(mandiTaxExemptForMode("CREDIT", true), true);
  assert.equal(mandiTaxExemptForMode(undefined, false), false, "an old bill is unchanged");

  // The tick is not offered where the answer is already settled -- a control that can only say one
  // thing teaches that the controls on this screen are decoration.
  assert.equal(offerMandiTaxTickForMode("CASH"), false);
  assert.equal(offerMandiTaxTickForMode("CREDIT"), true);
  assert.match(CASH_PURCHASE_NOTE, /no mandi tax/i);
  assert.match(CASH_PURCHASE_NOTE, /no rebate/i, "and the rebate that goes with it");
});

test("cash means paid on the spot, so there is no 'pay later' to offer", () => {
  const credit = paymentChoicesForMode("CREDIT", PURCHASE_PAYMENT_CHOICES);
  assert.deepEqual(credit.map((choice) => choice.value), ["CREDIT", "CASH"], "a mandi bill may be paid now or later");

  const cash = paymentChoicesForMode("CASH", PURCHASE_PAYMENT_CHOICES);
  assert.deepEqual(cash.map((choice) => choice.value), ["CASH"]);
  assert.equal(cash[0].title, "Paid now", "the one answer still says what it is");

  assert.equal(paymentTypeForMode("CASH"), "CASH");
  assert.equal(paymentTypeForMode("CREDIT"), null, "a mandi bill is still the person's choice");
});

test("a cash purchase left to pay later is refused in words the person can act on", () => {
  assert.equal(purchaseModeRefusal({ mode: "CREDIT", purchaseType: "CREDIT" }), null);
  assert.equal(purchaseModeRefusal({ mode: "CREDIT", purchaseType: "CASH" }), null);
  assert.equal(purchaseModeRefusal({ mode: "CASH", purchaseType: "CASH" }), null);
  assert.equal(purchaseModeRefusal(), null);

  const refusal = purchaseModeRefusal({ mode: "CASH", purchaseType: "credit" });
  assert.equal(refusal.code, "CASH_PURCHASE_CANNOT_BE_CREDIT");
  // Not "invalid combination": it says which choice to change and what to change it to.
  assert.match(refusal.message, /On credit \(mandi\)/);
});

test("the mandi tax question is not the payment question", () => {
  // The mistake this module exists to prevent: a mandi credit bill that happens to be paid the
  // moment it arrives is still a credit purchase, and must keep its mandi tax and its rebate.
  assert.equal(mandiTaxExemptForMode("CREDIT", false), false, "paid now or not, the mandi bill is taxed as the rules say");
  assert.notEqual(paymentTypeForMode("CREDIT"), "CASH");
});

test("the purchase screen asks it first, and the saved bill carries the answer", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

  // One derived answer, so the summaries, the rebate, the tick and the payload cannot disagree.
  assert.match(app, /const purchaseTaxOff = mandiTaxExemptForMode\(purchaseMode, purchaseMandiTaxOff\);/);
  assert.match(app, /purchase_mode: purchaseMode,/, "and it travels to the server, which decides again");

  // Asked before "What are you entering?", because it decides what the rest of the form may ask.
  const form = app.slice(app.indexOf('label="How was this bought?"'), app.indexOf('label="What are you entering?"'));
  assert.ok(form.length > 0 && form.length < 600, "the buying question comes first, and they stay together");
  assert.match(app, /<ChoiceCards choices=\{PURCHASE_MODES\} label="How was this bought\?"/);

  // The tick and the payment answers both follow the mode.
  assert.match(app, /offerMandiTaxTickForMode\(purchaseMode\) && offerMandiTaxChoice\(/);
  assert.match(app, /choices=\{paymentChoicesForMode\(purchaseMode, PURCHASE_PAYMENT_CHOICES\)\}/);
  // A saved bill is shown its mode, not asked again, and an old bill reads as the mandi's credit.
  assert.match(app, /setPurchaseMode\(readPurchaseMode\(purchase\.purchase_mode\)\);/);
});

test("the purchase screen refuses paying more than the bill before the cloud has to", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

  // 27 Dec 2026. He typed ₹400.00 against a bill of ₹400.06 and the save came back "Paid amount
  // cannot exceed net payable amount" -- from the cloud, naming no box and no figure, after the
  // whole bill was typed. (That bill's own cause was a cloud running yesterday's rebate rule, but
  // the screen had no business letting the question reach the cloud unanswered at all.)
  assert.match(app, /const purchasePaidOverBill = purchaseType === "CASH"/);
  // The same half-paisa the server allows, from the same constant, so the two draw one line.
  assert.match(app, /Number\(activePurchaseSummary\.netPayable \|\| 0\) \+ MONEY_TOLERANCE;/);
  assert.match(app, /MONEY_TOLERANCE,[\s\S]{0,200}from "\.\/local\/purchaseRebate"/);

  // It says both amounts and the box to change, and it says them while he is typing.
  assert.match(app, /This bill comes to \$\{currency\.format/);
  assert.match(app, /Change it to \$\{currency\.format/);
  assert.match(app, /\{purchasePaidOverBill && \(/, "said beside the payment boxes, not only on Save");
  assert.match(app, /if \(purchaseType === "CASH" && purchasePaidOverBill\) \{\s*\n\s*return problem\(purchasePaidOverBillMessage, "purchase-paid"\);/,
    "and it stops the save with the cursor in the box to change");
});

test("a save whose figures could not be refreshed says so", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // The project rule: a failure must never read as a silent success. The refreshes after a save are
  // what the Dashboard, All purchases and the supplier's outstanding are drawn from; their failure
  // used to be a console line under a cheerful "Purchase saved".
  assert.match(app, /const staleAfterSave = postSaveRefreshFailures\.length/);
  assert.match(app, /could not be refreshed just now/);
  assert.match(app, /\+ staleAfterSave\)\);/, "and it is part of the notice he actually reads");
});

test("App.jsx: switching to Cash works the amount out from the cash bill, not the credit one", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("const choosePurchaseMode = (value) => {");
  assert.ok(start > 0, "choosePurchaseMode is where the mode is answered");
  const body = app.slice(start, start + 1600);

  // It must NOT hand the job to choosePurchaseType. That reads `activePurchaseSummary` as it stands
  // in the render the click came from -- still the credit bill, mandi tax and rebate and all -- so
  // entering the fruit and then choosing Cash filled "Amount paid" with a figure larger than the
  // cash bill, and the summary showed a balance owed and "Partial" on a purchase paid in full on
  // the spot (27 Dec 2026). Nobody had typed that figure.
  assert.ok(!/choosePurchaseType\(/.test(body), "the cash amount is worked out here, not by the credit path");

  // Gross less the mandi tax a cash purchase cannot carry, and no rebate: a cash purchase earns none.
  assert.match(body, /grossAmount \|\| 0\) - Number\(activePurchaseSummary\.mandiTaxAmount \|\| 0\)/);
  assert.match(body, /setPurchaseType\("CASH"\)/);
  // A figure already in the box is kept unless the cash bill cannot take it.
  assert.match(body, /standing - cashNet > MONEY_TOLERANCE/);
});
