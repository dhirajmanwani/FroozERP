import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CASH_TO_CREDIT_ACTION_LABEL,
  CASH_TO_CREDIT_GOODS_NOTE,
  CASH_TO_CREDIT_MANDI_TAX_CHOICES,
  CASH_TO_CREDIT_NET_PENDING_NOTE,
  CASH_TO_CREDIT_PAID_CHOICES,
  cashToCreditDraft,
  cashToCreditOutcome,
  cashToCreditPayload,
  cashToCreditProblem,
  cashToCreditRefusal,
  cashToCreditSummary,
  offerCashToCredit,
} from "./purchaseModeCorrection.js";

/** The chikku bill of 1 Jan 2027: bought on cash, paid in full, the fruit already sold. */
const cashBill = {
  id: 412,
  itemCount: 1,
  purchase_mode: "CASH",
  purchase_type: "CASH",
  purchase_status: "COMPLETED",
  purchase_bill_status: "BILL_COMPLETED",
  supplier_id: "7",
  supplier_name: "Shop cash purchases",
  purchase_date: "2027-01-01T00:00:00.000Z",
  net_payable: "4200.00",
  paid_amount: "4200.00",
  balance_amount: "0.00",
  mandi_tax_amount: "0.00",
  rebate_amount: "0.00",
  active_bill_payments: 0,
};

const readyDraft = (changes = {}) => ({ ...cashToCreditDraft(cashBill), supplierId: "12", reason: "Galti se cash likha tha", ...changes });

test("only a cash bill that is still correctable is offered the switch", () => {
  assert.equal(cashToCreditRefusal(cashBill), "");
  assert.equal(offerCashToCredit(cashBill), true);

  // Cancelled is the most final, and the one reason-giver says it.
  assert.match(cashToCreditRefusal({ ...cashBill, purchase_status: "CANCELLED" }), /cancelled/i);

  // A pending arrival: no cash has gone out, so there is nothing to bring back. Asked BEFORE the
  // mode, because a pending row reads as CREDIT and "already credit" would be true about the wrong
  // thing.
  const pending = cashToCreditRefusal({ ...cashBill, purchase_mode: "CREDIT", purchase_bill_status: "BILL_PENDING" });
  assert.match(pending, /has not come yet/);
  assert.doesNotMatch(pending, /already/i);

  // Already on credit.
  assert.match(cashToCreditRefusal({ ...cashBill, purchase_mode: "CREDIT" }), /already/i);
  // A row with no mode at all is a bill from before the question existed: CREDIT, so nothing to do.
  assert.match(cashToCreditRefusal({ ...cashBill, purchase_mode: "" }), /already/i);

  // A payment entered in Accounts against the bill: the server refuses the save, so it is said first.
  assert.match(cashToCreditRefusal({ ...cashBill, active_bill_payments: 1 }), /payment in Accounts/);

  // THE point of this module: a cash purchase's own paid_amount is not a payment in Accounts. It is
  // the very cash the correction exists to return, and it must never block.
  assert.equal(cashToCreditRefusal({ ...cashBill, paid_amount: "4200.00", active_bill_payments: 0 }), "");
  // Missing is unknown, not zero, and an unknown never blocks (the rows this computer lists offline).
  for (const unknown of [undefined, null, "", "many"]) {
    assert.equal(cashToCreditRefusal({ ...cashBill, active_bill_payments: unknown }), "", `"${unknown}" says nothing either way`);
  }
  assert.equal(cashToCreditRefusal(null), "");
  assert.equal(offerCashToCredit(null), false);
});

test("the dialog starts with no supplier, with mandi tax, and nothing paid", () => {
  const draft = cashToCreditDraft(cashBill);
  // Never the cash-drawer account the bill is filed under: on credit that would file a debt against
  // the shop itself (`shouldClearCashPurchaseSupplier`'s reasoning).
  assert.equal(draft.supplierId, "");
  assert.notEqual(draft.supplierId, cashBill.supplier_id);
  assert.equal(draft.mandiTaxOff, false, "a mandi bill carrying tax is the ordinary credit purchase");
  assert.equal(draft.somethingPaid, false, "nothing paid: the whole cash comes back");
  assert.equal(draft.paidAmount, "");
  assert.equal(draft.paidTyped, false, "an empty box and a typed 0 are different answers");
  assert.equal(draft.reason, "");
  assert.equal(draft.paymentDate, "2027-01-01", "the day the money actually moved");
});

test("the whole cash comes back when nothing is paid, and the mandi is owed the bill", () => {
  const view = cashToCreditSummary({ bill: cashBill, draft: readyDraft({ mandiTaxOff: true }) });
  assert.equal(view.before.net, 4200);
  assert.equal(view.before.paid, 4200);
  assert.equal(view.after.paid, 0);
  assert.equal(view.after.net, 4200, "no mandi tax: same fruits, same rates, same charges, same net");
  assert.equal(view.cashBack, 4200, "the cash that went out comes back again");
  assert.equal(view.nowOwed, 4200);
  assert.equal(view.overPaid, null);
  assert.equal(view.netKnown, true);
});

test("part paid returns only the rest", () => {
  const view = cashToCreditSummary({ bill: cashBill, draft: readyDraft({ mandiTaxOff: true, somethingPaid: true, paidAmount: "1500", paidTyped: true }) });
  assert.equal(view.cashBack, 2700);
  assert.equal(view.nowOwed, 2700);
  assert.equal(view.after.paid, 1500);
  assert.equal(view.after.status, "Part paid");
});

test("with mandi tax the new net is the server's, and it reads as a dash rather than a guess", () => {
  const view = cashToCreditSummary({ bill: cashBill, draft: readyDraft() });
  assert.equal(view.after.net, null, "the origin rules and the rebate slab are decided on the server alone");
  assert.equal(view.after.netNote, CASH_TO_CREDIT_NET_PENDING_NOTE);
  assert.equal(view.nowOwed, null);
  assert.equal(view.nowOwedNote, CASH_TO_CREDIT_NET_PENDING_NOTE);
  assert.equal(view.netKnown, false);
  // The cash coming back does not depend on the new net at all, so it is still stated outright.
  assert.equal(view.cashBack, 4200);
  // And the correction is still saveable: the server is the one that prices it.
  assert.equal(cashToCreditProblem(readyDraft(), cashBill, {}), "");
});

test("an unreadable figure is a dash and a blocked button, never ₹0.00", () => {
  // CLAUDE.md: errors must never render as zero.
  const noNet = { ...cashBill, net_payable: null };
  assert.equal(cashToCreditSummary({ bill: noNet, draft: readyDraft() }).before.net, null);
  assert.match(cashToCreditProblem(readyDraft(), noNet, {}), /net payable could not be read/);

  const noPaid = { ...cashBill, paid_amount: "" };
  const view = cashToCreditSummary({ bill: noPaid, draft: readyDraft() });
  assert.equal(view.before.paid, null);
  assert.equal(view.cashBack, null, "not ₹0.00: nobody knows what comes back");
  assert.match(cashToCreditProblem(readyDraft(), noPaid, {}), /how much cash comes back/);

  // A genuine zero survives: a cash bill entered with nothing paid is a real, readable answer.
  const nothingPaid = { ...cashBill, paid_amount: "0", balance_amount: "4200" };
  assert.equal(cashToCreditSummary({ bill: nothingPaid, draft: readyDraft() }).before.paid, 0);
  assert.equal(cashToCreditSummary({ bill: nothingPaid, draft: readyDraft() }).cashBack, 0);
  assert.equal(cashToCreditProblem(readyDraft(), nothingPaid, {}), "", "0 is not an unreadable figure");
});

test("the four answers the dialog asks for, in the order it asks them", () => {
  assert.match(cashToCreditProblem(readyDraft({ supplierId: "" }), cashBill, {}), /mandi firm this bill is really from/);

  // The shop's own cash account would leave the bill owing money to the shop itself.
  const onCashAccount = cashToCreditProblem(readyDraft({ supplierId: "7" }), cashBill, { cashPurchaseSupplierId: 7 });
  assert.match(onCashAccount, /shop's own cash account/);
  // Compared as a canonical id, never with Number(): "7" and 7 are the same account here.
  assert.match(cashToCreditProblem(readyDraft({ supplierId: 7 }), cashBill, { cashPurchaseSupplierId: "7" }), /shop's own cash account/);
  // No account named in Settings is not a reason to block anything.
  assert.equal(cashToCreditProblem(readyDraft({ supplierId: "7" }), cashBill, { cashPurchaseSupplierId: 0 }), "");

  // "Part of it was paid" with an empty box is an unanswered question, not zero.
  assert.match(cashToCreditProblem(readyDraft({ somethingPaid: true }), cashBill, {}), /actually been paid/);
  assert.match(cashToCreditProblem(readyDraft({ somethingPaid: true, paidAmount: "abc" }), cashBill, {}), /actually been paid/);
  assert.match(cashToCreditProblem(readyDraft({ somethingPaid: true, paidAmount: "-5" }), cashBill, {}), /actually been paid/);
  assert.match(cashToCreditProblem(readyDraft({ somethingPaid: true, paidAmount: "100", paymentMode: "" }), cashBill, {}), /how that payment was made/);

  // Paid over the bill is named with both figures, never clamped silently (`purchaseEntrySummary`).
  const over = cashToCreditProblem(readyDraft({ mandiTaxOff: true, somethingPaid: true, paidAmount: "5000" }), cashBill, {});
  assert.match(over, /Paid over the bill/);
  assert.match(over, /₹4,200\.00/);
  assert.match(over, /₹5,000\.00/);
  // Paying the bill out exactly is not over it.
  assert.equal(cashToCreditProblem(readyDraft({ mandiTaxOff: true, somethingPaid: true, paidAmount: "4200" }), cashBill, {}), "");

  assert.match(cashToCreditProblem(readyDraft({ reason: "  " }), cashBill, {}), /why this is being corrected/);
  assert.equal(cashToCreditProblem(readyDraft(), cashBill, {}), "");

  // A bill that cannot be corrected at all is the first thing said, whatever the draft holds.
  assert.match(cashToCreditProblem(readyDraft(), { ...cashBill, purchase_status: "CANCELLED" }, {}), /cancelled/i);
});

test("the payload is the mode correction and nothing about the goods", () => {
  const payload = cashToCreditPayload({ bill: cashBill, draft: readyDraft() });
  assert.deepEqual(payload, {
    reason: "Galti se cash likha tha",
    purchase_mode: "CREDIT",
    supplier_id: "12",
    mandi_tax_exempt: false,
    paid_amount: 0,
  });
  // No items, no quantity, no rate: the server reprices the bill's own stored fruits, which is what
  // makes this work on a lot that is already sold.
  for (const key of ["items", "quantity", "purchase_rate", "product_id", "lot_name", "purchase_charges", "remove"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, key), false, `${key} has no business on this route`);
  }
  // Nor bill_number / bill_date: absent keeps what the bill was saved with.
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "bill_number"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "bill_date"), false);

  // "Without mandi tax" is his own answer and travels explicitly, so the TRUE a cash bill was stored
  // with cannot be inherited by accident.
  assert.equal(cashToCreditPayload({ bill: cashBill, draft: readyDraft({ mandiTaxOff: true }) }).mandi_tax_exempt, true);

  // A payment only carries its mode, reference and date when there is a payment.
  const paid = cashToCreditPayload({ bill: cashBill, draft: readyDraft({ somethingPaid: true, paidAmount: "1500", paymentMode: "UPI", paymentReference: "UPI-99" }) });
  assert.equal(paid.paid_amount, 1500);
  assert.equal(paid.payment_mode, "UPI");
  assert.equal(paid.payment_reference_number, "UPI-99");
  assert.equal(paid.payment_date, "2027-01-01");
  assert.equal(Object.prototype.hasOwnProperty.call(cashToCreditPayload({ bill: cashBill, draft: readyDraft() }), "payment_mode"), false);
});

test("the outcome is said in money, and a figure the server could not read is not ₹0", () => {
  const money = (value) => `₹${Number(value).toFixed(2)}`;
  const said = cashToCreditOutcome({ cash_returned: 4200, now_owed: 4200, supplier_name: "Ramesh Traders" }, { money });
  assert.match(said, /₹4200\.00 cash wapas/);
  assert.match(said, /₹4200\.00 ab Ramesh Traders ko dena hai/);

  const unread = cashToCreditOutcome({ cash_returned: null, now_owed: null }, { money });
  assert.doesNotMatch(unread, /₹0/, "a failed read must never look like ₹0 cash wapas");
  assert.match(unread, /could not be read/);
  assert.match(unread, /All purchases/, "and it says where to look instead");

  // 0 from the server is a real answer (he had already paid the whole thing to the mandi).
  assert.match(cashToCreditOutcome({ cash_returned: 0, now_owed: 0 }, { money }), /₹0\.00 cash wapas/);
});

test("the screen wires the correction to the one list that reaches every saved bill", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

  // The action cell of PurchaseFinder, beside Edit: the only list that reaches every saved bill.
  const start = app.indexOf("function PurchaseFinder(");
  const finder = app.slice(start, app.indexOf("\nfunction ", start + 10));
  assert.match(finder, /onCorrectMode/, "the correction is offered from the finder's action cell");
  assert.match(finder, /isCashPurchase\(bill\.purchase_mode\)/, "and only on a bill whose stored mode reads CASH");
  assert.match(finder, /const modeBlock = cashToCreditRefusal\(bill\);/, "a cash bill that cannot be corrected says why, rather than going grey in silence");
  assert.match(finder, /offerCashToCredit\(viewingBill\)/, "and the open bill offers it only when it can be made");
  assert.match(finder, /CASH_TO_CREDIT_ACTION_LABEL/, "one short label, so the row does not run off the edge");

  // "View bill" saying "Paid with the bill" is where he notices the mistake, so it is offered there
  // too -- behind an optional prop, the way InvoiceModal takes canEdit / onEdit / editRefusal.
  assert.match(app, /function PurchaseBillDialog\(\{ bill, businessName = "", canCorrectMode = false, onClose, onCorrectMode = null \}\)/);

  // The figures come from the pure module on every render, never from the entry form's summaries --
  // those lag a render behind any set* in the same handler (27 Dec 2026, when that moved money).
  const dialogStart = app.indexOf("function CashToCreditDialog(");
  assert.ok(dialogStart > 0, "the dialog is its own component");
  const dialog = app.slice(dialogStart, app.indexOf("\nfunction ", dialogStart + 10));
  assert.match(dialog, /cashToCreditSummary\(\{ bill, draft \}\)/);
  assert.doesNotMatch(dialog, /activePurchaseSummary|purchaseCartSummary/);
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /event\.key === "Escape"/, "Escape closes it, like every other dialog here");
  assert.match(dialog, /cashToCreditProblem\(/, "the confirm button says why it is off");
  assert.match(dialog, /MISSING_VALUE/, "an unreadable figure draws as the app's dash");
  // The question the suite of purchaseMode.js pins must stay the entry form's alone.
  assert.doesNotMatch(dialog, /How was this bought\?/);

  // The save: the mode route, the same refresh the purchase save does, and one operation id reused
  // on a retry so a timed-out correction cannot return the cash twice.
  const handler = app.slice(app.indexOf("  const correctPurchaseMode = async ("));
  const body = handler.slice(0, handler.indexOf("\n  };") + 5);
  assert.match(body, /\/purchase-mode`/);
  assert.match(body, /axios\.put\(/);
  assert.match(body, /cashToCreditPayload\(/);
  assert.match(body, /modeCorrectionWriteRef\.current\.operationId/, "the same operation id on a retry");
  assert.match(body, /Promise\.allSettled\(\[\s*\n\s*loadDashboardData\(\),\s*\n\s*loadPurchases\(\)/);
  assert.match(body, /staleAfterSave/, "a failed refresh is said, not hidden");
  assert.match(body, /cashToCreditOutcome\(/);
  assert.match(body, /plainRefusalMessage\(error\)/, "the server's own sentence comes first");

  // The app's dash beside a table in a dialog: either min-width: 0 or money lines. This one uses
  // money lines, and the class is declared beside the escape hatch all the same.
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\.cash-to-credit-modal/);
  assert.match(css, /\.purchase-finder-table\) \.table-actions-row/, "the finder's action row wraps instead of running off the edge");
});

test("the copy says the three things he asked about", () => {
  assert.match(CASH_TO_CREDIT_GOODS_NOTE, /do not change/);
  assert.match(CASH_TO_CREDIT_GOODS_NOTE, /already been sold/);
  assert.equal(CASH_TO_CREDIT_ACTION_LABEL.length <= 16, true, "it sits in a table's action cell");
  assert.deepEqual(CASH_TO_CREDIT_MANDI_TAX_CHOICES.map((choice) => choice.value), ["WITH_TAX", "NO_TAX"]);
  assert.deepEqual(CASH_TO_CREDIT_PAID_CHOICES.map((choice) => choice.value), ["NOTHING", "SOMETHING"]);
  assert.match(CASH_TO_CREDIT_PAID_CHOICES[0].help, /whole cash comes back/);
});
