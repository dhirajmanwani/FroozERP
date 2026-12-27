// How the maal was bought: on the mandi's credit, or with cash on the spot.
//
// The owner, 27 Dec 2026:
//
//   "dekh do tarike se maal liya jata he. One on credit and other on cash.
//    Credit - kabhi kabhi bill receive tabhi ho jata he pr mostly baad me hota he. Is me do mode
//    hote he mandi tax ya no mandi tax.
//    Aur cash mode mtlb usi time maal kharid liya. Isme koi tax nhi."
//
// ## Why this is not the Pay later / Paid now question the screen already asked
//
// That question is about the *money*: has the supplier been paid yet. This one is about the
// *purchase*: was it taken on the mandi's credit or bought outright. They look alike and are not,
// and conflating them is exactly the mistake to avoid -- a mandi credit bill that happens to be
// paid the moment it arrives is still a credit purchase and still carries its mandi tax. Reading
// "Paid now" as "cash purchase" would quietly strip the tax off such a bill, and with it the
// rebate (`purchaseRebate.js` rule 6), which is real money on a real supplier's account.
//
// ## What each mode decides
//
// - CREDIT: the mandi's own bill. It may come with the goods or weeks later, and it may carry mandi
//   tax or not -- that is the "No mandi tax on this one" tick, and it stays the person's to make.
// - CASH: bought and paid on the spot. There is no mandi bill, so there is no mandi tax to charge
//   and nothing to offer a tick about; and with no tax there is no rebate either. The payment is
//   "Paid now" by definition -- that is what buying with cash means -- so the payment question has
//   only one answer and the screen does not pretend otherwise.
//
// The server is the authority: it stores the mode on the bill (`purchases.purchase_mode`) and
// applies these rules again when the bill is saved, joined, completed or corrected, so a bill
// cannot be made to carry mandi tax by any route once it is a cash purchase.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

/** The mode a bill carries when nothing says otherwise. Every bill saved before 27 Dec 2026. */
export const DEFAULT_PURCHASE_MODE = "CREDIT";

export const PURCHASE_MODES = Object.freeze([
  Object.freeze({
    value: "CREDIT",
    title: "On credit (mandi)",
    help: "The mandi's bill. It may come with the goods or later, with mandi tax or without.",
  }),
  Object.freeze({
    value: "CASH",
    title: "Cash, bought on the spot",
    help: "Bought and paid then and there. No mandi tax, and so no rebate.",
  }),
]);

const MODE_VALUES = new Set(PURCHASE_MODES.map((mode) => mode.value));

/**
 * The mode as a value this app knows, or the default.
 *
 * A stored NULL, an empty column on an old row, or anything unrecognised reads as CREDIT: every
 * bill saved before this question existed was a mandi purchase, and CREDIT is the mode that
 * changes nothing (it leaves the tax tick exactly where the bill already had it).
 */
export const readPurchaseMode = (value) => {
  const text = String(value ?? "").trim().toUpperCase();
  return MODE_VALUES.has(text) ? text : DEFAULT_PURCHASE_MODE;
};

/** Bought with cash on the spot. */
export const isCashPurchase = (mode) => readPurchaseMode(mode) === "CASH";

/**
 * May this bill carry mandi tax at all?
 *
 * Only a credit purchase can. This is asked before the shop's own rules and before the tick: a cash
 * purchase has no mandi bill, so there is nothing for the rules to charge on.
 */
export const purchaseModeAllowsMandiTax = (mode) => !isCashPurchase(mode);

/**
 * The tick's value this bill must be saved with, whatever the box on screen says.
 *
 * A cash purchase is always exempt. A credit purchase keeps the person's own answer. Used on both
 * sides, so the screen and the server can never disagree about it.
 */
export const mandiTaxExemptForMode = (mode, ticked = false) => (isCashPurchase(mode) ? true : ticked === true);

/** Is the "No mandi tax on this one" tick worth showing? Only where the answer is still open. */
export const offerMandiTaxTickForMode = (mode) => purchaseModeAllowsMandiTax(mode);

/** Said under the summary of a cash purchase, so a bill with no tax says why. */
export const CASH_PURCHASE_NOTE = "Bought with cash on the spot, so no mandi tax and no rebate.";

/**
 * The payment answers this mode allows.
 *
 * Cash means paid on the spot, so "Pay later" is not one of them. The amount is still typed: paying
 * a little short leaves the rest owed, exactly as it does today.
 */
export const paymentChoicesForMode = (mode, choices = []) => (
  isCashPurchase(mode) ? choices.filter((choice) => choice.value === "CASH") : choices
);

/** The payment type a mode forces, or null where the person still chooses. */
export const paymentTypeForMode = (mode) => (isCashPurchase(mode) ? "CASH" : null);

/**
 * Is what is being saved self-consistent? A cash purchase cannot be on credit.
 *
 * The screen never lets the pair happen, so this is the server's backstop and a plain message
 * rather than a silent correction: quietly rewriting one of the two would save a bill the person
 * did not enter.
 */
export const purchaseModeRefusal = ({ mode, purchaseType } = {}) => {
  if (!isCashPurchase(mode)) return null;
  if (String(purchaseType || "").trim().toUpperCase() === "CREDIT") {
    return {
      code: "CASH_PURCHASE_CANNOT_BE_CREDIT",
      message: "This is a cash purchase, bought and paid on the spot, so it cannot be left to pay later. Choose \"On credit (mandi)\" if the supplier is to be paid later.",
    };
  }
  return null;
};
