/**
 * Correcting a cash purchase that should have been on the mandi's credit.
 *
 * The owner, 1 Jan 2027:
 *
 *   "Now in the morning i thought i purchased chikku on cash and made an entry of that on cash and
 *    the product has also gone, what if i want to switch it to credit. The logic should be such
 *    that the cash that went out comes back again. And cash entry gets switched to credit section."
 *
 * ## What is actually being corrected
 *
 * Not the goods. The chikku came, it was taken into stock, and by the time he noticed, it had been
 * sold. Nothing about the fruit, the kilos or the rate is wrong -- what is wrong is *how the bill
 * says it was bought*. So this correction touches one axis and leaves the rest of the bill exactly
 * as it stands: the server reprices the bill's own stored fruits, rates and quantities and sends no
 * `items` at all, which is why a sold-out lot is no obstacle.
 *
 * Three things follow from the switch, and the screen says all three in money before he presses it:
 *
 * 1. **The cash comes back.** A cash purchase was paid on the spot, so its `paid_amount` left the
 *    drawer. On credit, nothing has been paid yet (or only part of it), and the difference is
 *    returned. That figure -- `cashBack` -- is the one he asked for by name.
 * 2. **The bill moves to the mandi firm.** A cash purchase is filed under the shop's own cash
 *    account (`cashPurchaseSupplier.js`), which is not a firm anybody owes money to. The real
 *    supplier has to be named, and it may not be that cash account: the shop would be owing itself.
 * 3. **Mandi tax becomes possible.** A cash purchase carries none by definition. A credit bill may
 *    or may not, and that stays his answer ("with mandi tax / without mandi tax"), not a guess.
 *
 * ## Why this is its own module and not part of `purchaseMode.js`
 *
 * `purchaseMode.js` is the shared contract with the server about what each mode *means*, pinned
 * tightly by its suite. This is a screen's rule about one correction. They share the reading of a
 * mode and nothing else.
 *
 * ## Why the "after" net is sometimes a dash
 *
 * With no mandi tax the corrected bill comes to exactly what it came to before: same fruits, same
 * rates, same charges, and no tax means no rebate either. That net is stated outright.
 *
 * With mandi tax, the new net is the shop's origin rules and its rebate slab applied afresh, and
 * the server is the only place those are decided (`decidePurchaseBillRebate`). Guessing here would
 * put a figure on screen that the save then disagrees with -- about money. So it reads as a dash
 * with "Worked out when you save" beside it, the way an uncomputed rebate already does in
 * `purchaseBillView.js`. A dash that says why is an answer; a confident wrong number is not.
 *
 * CLAUDE.md, throughout: a figure that cannot be read is `null` and draws as a dash, never 0.
 *
 * Pure: no React, no Tauri, so `node --test` loads it directly.
 */

import { isCashPurchase, readPurchaseMode } from "./purchaseMode.js";
import { readCashPurchaseSupplierId } from "./cashPurchaseSupplier.js";
import { purchaseEditRefusal } from "./purchaseRows.js";
import { MONEY_TOLERANCE } from "./purchaseRebate.js";
import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

const text = (value) => String(value ?? "").trim();
const upper = (value) => text(value).toUpperCase();
const money2 = (value) => Math.round(value * 100) / 100;

/** Rupees in words a message can carry. The screen's own `currency.format` is not in a pure module. */
const rupees = (value) => `₹${Number(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * A stored figure as money, or null. The same semantics as `purchaseBillView.js`: a blank, a NULL
 * or rubbish is `null`, and 0 is a real amount that survives (nothing paid is a true answer here
 * three times over -- the new payment, the charges and the rebate).
 */
const readMoney = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? money2(number) : null;
};

/** The mode the bill is stored with, whatever the row calls it. */
const billMode = (bill) => readPurchaseMode(bill?.purchase_mode);

/** The words on the button and at the top of the dialog. Kept short: it sits in a table's action cell. */
export const CASH_TO_CREDIT_ACTION_LABEL = "Make it credit";

export const CASH_TO_CREDIT_TITLE = "Correct this to a credit purchase";

export const CASH_TO_CREDIT_SUBTITLE =
  "The bill was entered as bought with cash on the spot. This files it as the mandi's credit bill instead: "
  + "the cash that went out comes back into the drawer, and the amount moves to what the mandi is owed.";

/** Said once, plainly, because it is the fear this correction has to answer. */
export const CASH_TO_CREDIT_GOODS_NOTE =
  "The fruit, the quantities and the rates do not change. This works even though the stock has already been sold — "
  + "only the way the bill was paid for moves.";

export const CASH_TO_CREDIT_MANDI_TAX_QUESTION = "Does this bill carry mandi tax?";

export const CASH_TO_CREDIT_PAID_QUESTION = "Has anything actually been paid to the mandi?";

/** The two answers to the mandi-tax question, as cards. `true` means the tick is on (exempt). */
export const CASH_TO_CREDIT_MANDI_TAX_CHOICES = Object.freeze([
  Object.freeze({
    value: "WITH_TAX",
    title: "With mandi tax",
    help: "The mandi's bill charges it. The shop's own rules work out how much, and the rebate with it.",
  }),
  Object.freeze({
    value: "NO_TAX",
    title: "Without mandi tax",
    help: "No mandi tax on this one, so no rebate either. The bill comes to what it comes to now.",
  }),
]);

export const CASH_TO_CREDIT_PAID_CHOICES = Object.freeze([
  Object.freeze({
    value: "NOTHING",
    title: "Nothing paid yet",
    help: "The whole cash comes back, and the full amount stands against the mandi.",
  }),
  Object.freeze({
    value: "SOMETHING",
    title: "Part of it was paid",
    help: "Only the rest of the cash comes back. Say how much was actually paid.",
  }),
]);

/** Said under the "after" column when the new net is the server's to work out. */
export const CASH_TO_CREDIT_NET_PENDING_NOTE = "Worked out when you save";

/**
 * Why this bill cannot be corrected to a credit purchase, in the words the screen shows, or "".
 *
 * Most final first, and in the order the server answers them, so the sentence he reads before the
 * press is the sentence he would have read after it:
 *
 * 1. **Cancelled.** Nothing on it can change (`purchaseEditRefusal`, the one reason-giver).
 * 2. **A pending arrival.** The mandi's goods with no bill yet, so no cash has gone out and there
 *    is nothing to bring back. Asked before the mode, because a pending row always reads as CREDIT
 *    and "already credit" would be a true sentence about the wrong thing.
 * 3. **Already on credit.** There is no cash to return.
 * 4. **A payment in Accounts against the bill** (`purchaseEditRefusal` again).
 *
 * A cash purchase's own `paid_amount` is NOT a payment in Accounts and must never block: it is the
 * very cash this correction exists to return. Only `active_bill_payments` -- a receipt entered in
 * Pay Supplier against the bill -- stands in the way, and a missing count is unknown, not zero.
 */
export const cashToCreditRefusal = (bill) => {
  if (!bill) return "";
  const editBlock = purchaseEditRefusal(bill, { itemCount: Number(bill?.itemCount) || 1 });
  if (upper(bill?.purchase_status) === "CANCELLED") return editBlock;
  if (upper(bill?.purchase_bill_status) === "BILL_PENDING") {
    return "This arrival's bill has not come yet, so no cash has gone out and there is nothing to correct. "
      + "Enter it with \"Bill received\" when the mandi's bill arrives.";
  }
  if (!isCashPurchase(billMode(bill))) {
    return "This bill is already \"On credit (mandi)\", so there is no cash to bring back. "
      + "Anything else on it is changed with \"Edit bill\".";
  }
  return editBlock;
};

/** True when this bill is one the correction can be offered on at all. */
export const offerCashToCredit = (bill) => Boolean(bill) && cashToCreditRefusal(bill) === "";

/**
 * The dialog's starting state.
 *
 * - `supplierId` starts **empty**, never the cash account the bill is filed under. That account is
 *   the shop's own drawer, and `shouldClearCashPurchaseSupplier` already says why leaving it on a
 *   credit bill is wrong: it would file a debt against the shop itself. Pre-filling the firm he has
 *   to correct is also the one prompt most likely to be clicked past.
 * - `mandiTaxOff` starts `false` -- "with mandi tax" -- because a mandi bill carrying tax is the
 *   ordinary credit purchase, and the exemption is the exception everywhere else in this app.
 * - The paid box starts empty with `paidTyped: false` beside it, the `purchasePaidTyped` precedent:
 *   an empty box and a typed 0 are different answers, and only the second is his.
 * - `paymentDate` starts on the bill's own purchase date, which is the day the money actually moved.
 */
export const cashToCreditDraft = (bill) => ({
  supplierId: "",
  mandiTaxOff: false,
  somethingPaid: false,
  paidAmount: "",
  paidTyped: false,
  paymentMode: "CASH",
  paymentReference: "",
  paymentDate: text(bill?.purchase_date).slice(0, 10),
  reason: "",
});

/** What the draft says has been paid to the mandi: a number, or null when it cannot be read. */
const draftPaidAmount = (draft) => {
  if (draft?.somethingPaid !== true) return 0;
  const typed = text(draft?.paidAmount);
  if (typed === "") return null;
  const amount = readMoney(typed);
  return amount === null || amount < 0 ? null : amount;
};

/**
 * The before-and-after the dialog states in money, and the two headline figures.
 *
 * Computed from `(bill, draft)` on every render and from nothing else. Never from the entry form's
 * `activePurchaseSummary` / `purchaseSummary` / `purchaseCartSummary`: those belong to Purchase
 * Entry and lag a render behind any `set*` in the same handler, which is exactly how a wrong figure
 * moved money on 27 Dec 2026.
 */
export const cashToCreditSummary = ({ bill, draft } = {}) => {
  const netBefore = readMoney(bill?.net_payable);
  const paidBefore = readMoney(bill?.paid_amount);
  const taxOff = draft?.mandiTaxOff === true;
  const paidAfter = draftPaidAmount(draft);
  // No mandi tax means no tax and no rebate, so the corrected bill comes to exactly what it does
  // now. With tax, both are the server's to decide (see this file's note).
  const netAfter = taxOff ? netBefore : null;
  const cashBack = paidBefore === null || paidAfter === null ? null : money2(paidBefore - paidAfter);
  const overPaid = netAfter !== null && paidAfter !== null && paidAfter - netAfter > MONEY_TOLERANCE
    ? money2(paidAfter - netAfter)
    : null;
  const nowOwed = netAfter === null || paidAfter === null
    ? null
    : money2(Math.max(netAfter - paidAfter, 0));
  return {
    before: {
      mode: "Cash, bought on the spot",
      supplier: text(bill?.supplier_name),
      mandiTax: readMoney(bill?.mandi_tax_amount),
      rebate: readMoney(bill?.rebate_amount),
      net: netBefore,
      paid: paidBefore,
      balance: readMoney(bill?.balance_amount),
      status: "Paid with the bill",
    },
    after: {
      mode: "On credit (mandi)",
      mandiTaxWords: taxOff ? "No mandi tax" : "Mandi tax as the rules charge",
      // A dash with a reason beside it, never a 0 standing in for an unread figure.
      net: netAfter,
      netNote: netAfter === null ? CASH_TO_CREDIT_NET_PENDING_NOTE : "",
      paid: paidAfter,
      status: paidAfter === null ? "" : paidAfter > 0 ? "Part paid" : "Nothing paid yet",
    },
    // The two lines he asked for, by name.
    cashBack,
    nowOwed,
    nowOwedNote: nowOwed === null ? CASH_TO_CREDIT_NET_PENDING_NOTE : "",
    // Named, never clamped, exactly as `purchaseEntrySummary` names it.
    overPaid,
    overPaidLabel: "Paid over the bill",
    netKnown: netAfter !== null,
  };
};

/**
 * The one line stopping the correction from being saved, or "".
 *
 * The bill's own unreadable figures come first: if the net or what was paid cannot be read, the
 * headline figures are dashes, and a correction whose "how much cash comes back" is a dash must not
 * be pressable at all. Then the draft's own four answers, in the order the dialog asks them.
 */
export const cashToCreditProblem = (draft, bill, { cashPurchaseSupplierId = null } = {}) => {
  const refusal = cashToCreditRefusal(bill);
  if (refusal) return refusal;
  if (readMoney(bill?.net_payable) === null) {
    return "This bill's net payable could not be read, so what it becomes on credit cannot be shown. "
      + "Reload All purchases and try again.";
  }
  if (readMoney(bill?.paid_amount) === null) {
    return "What was paid on this bill could not be read, so how much cash comes back cannot be worked out. "
      + "Reload All purchases and try again.";
  }
  const supplierId = canonicalInventoryId(draft?.supplierId);
  if (!supplierId) return "Choose the mandi firm this bill is really from.";
  const cashAccount = readCashPurchaseSupplierId(cashPurchaseSupplierId);
  if (cashAccount !== null && inventoryIdsEqual(supplierId, cashAccount)) {
    return "That is the shop's own cash account, named in Settings, Business Rules as \"Supplier account for cash "
      + "purchases\". On credit the bill would owe money to the shop itself. Choose the mandi firm the goods were "
      + "actually bought from.";
  }
  const paidAfter = draftPaidAmount(draft);
  if (paidAfter === null) {
    return "Enter what has actually been paid to the mandi, or say nothing has been paid yet.";
  }
  if (paidAfter > 0 && !text(draft?.paymentMode)) return "Choose how that payment was made.";
  const summary = cashToCreditSummary({ bill, draft });
  if (summary.overPaid !== null) {
    return `Paid over the bill: it comes to ${rupees(summary.after.net)} on credit and ${rupees(paidAfter)} `
      + `is entered as paid. Change it to ${rupees(summary.after.net)} or less.`;
  }
  if (!text(draft?.reason)) return "Say why this is being corrected. It is kept in the bill's history.";
  return "";
};

/**
 * The body `PUT /api/v3/purchases/:id/purchase-mode` takes.
 *
 * No `items`: the server reprices the bill's own stored fruits, rates and quantities, and anything
 * about the goods that arrived in the body is dropped there rather than obeyed. `bill_number` and
 * `bill_date` are left out, so the bill keeps the ones it was saved with -- this dialog does not
 * ask about them, and an absent key is the server's "keep what is stored".
 */
export const cashToCreditPayload = ({ bill: _bill, draft } = {}) => {
  const paidAfter = draftPaidAmount(draft);
  const paid = paidAfter === null ? 0 : paidAfter;
  const payload = {
    reason: text(draft?.reason),
    purchase_mode: "CREDIT",
    supplier_id: canonicalInventoryId(draft?.supplierId),
    mandi_tax_exempt: draft?.mandiTaxOff === true,
    paid_amount: paid,
  };
  if (paid > 0) {
    payload.payment_mode = text(draft?.paymentMode) || "CASH";
    const reference = text(draft?.paymentReference);
    if (reference) payload.payment_reference_number = reference;
    const date = text(draft?.paymentDate);
    if (date) payload.payment_date = date;
  }
  return payload;
};

/**
 * What the save actually did, in money, in the app's own register.
 *
 * The server's own figures, not the screen's guess: `cash_returned` is what came back into the
 * drawer and `now_owed` is the new balance, and either is `null` where the server could not read
 * it. A null is said as a missing figure, never as ₹0 -- "₹0 cash wapas" is a sentence about money
 * and must not be what a failed read looks like.
 */
export const cashToCreditOutcome = (response = {}, { money = (value) => String(value), supplierName = "" } = {}) => {
  const cashBack = readMoney(response?.cash_returned);
  const owed = readMoney(response?.now_owed);
  const firm = text(response?.supplier_name) || text(supplierName);
  const cashWords = cashBack === null ? "The cash that comes back could not be read" : `${money(cashBack)} cash wapas`;
  const owedWords = owed === null
    ? "what is now owed could not be read"
    : `${money(owed)} ab ${firm ? `${firm} ko` : "mandi ko"} dena hai`;
  return `Bill corrected to a credit purchase. ${cashWords}, ${owedWords}.`
    + (cashBack === null || owed === null ? " Open the bill in All purchases to see the figures." : "");
};
