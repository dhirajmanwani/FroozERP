// The supplier account a cash purchase is filed under.
//
// The owner, 28 Dec 2026: "for cash, bought on the spot - it automatically goes on the cash
// account ive made", and when asked where that account is: "supplier account me". Then the two
// limits: "cash wale purchase me hi ye feature. Credit wale ko hath nhi lagana. Aur cash payment
// isse jodh dena."
//
// ## What he actually keeps
//
// Buying with cash on the spot is not buying from a named mandi firm on credit: the money leaves
// the drawer and the bill is finished there and then. He keeps all of that under one account he
// made himself in Accounts -- a supplier-shaped account standing for the cash he buys with -- so
// that one ledger shows every spot purchase and the cash that paid for it. The app made him pick
// it from the supplier list by hand on every such bill, which is both a keystroke and a chance to
// file the bill under the wrong firm.
//
// ## What this decides, and what it must not touch
//
// - The shop names that account once, in Settings. Nothing is guessed from a supplier's name: an
//   account called "Cash" in one shop is a real firm in another.
// - It is filled in on a CASH purchase only, and only while the supplier box is still empty, so it
//   never overwrites an answer already given. He can change it on any bill.
// - **A credit purchase is not touched at all**, which is his instruction and also the safer rule:
//   a mandi bill belongs to the mandi firm that issued it, and filing it elsewhere would move what
//   he owes that firm.
// - The payment needs no wiring of its own. What a purchase pays for is the purchase's own
//   supplier, so once the bill carries this account the cash paid on it is already on the same
//   ledger -- and the Cash Book still reads it from the purchase row, once (server.js, the
//   `FROM purchases p` arm of the cash-book union).
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

/** A stored setting as an id this app can use, or null. 0, "", NULL and rubbish all read as null. */
export const readCashPurchaseSupplierId = (value) => {
  const id = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/** Said in Settings, where the account is named. */
export const CASH_PURCHASE_SUPPLIER_LABEL = "Supplier account for cash purchases";

export const CASH_PURCHASE_SUPPLIER_HINT =
  "Chosen by itself when a purchase is bought with cash on the spot. Credit purchases are not affected, and the account can be changed on any bill.";

/** The empty answer, so the box reads as a choice nobody has made rather than a shop with none. */
export const NO_CASH_PURCHASE_SUPPLIER = "Not set — choose the supplier on each cash bill";

/**
 * The account to fill in, or null.
 *
 * `suppliers` is the list the screen is already showing. An account that has been deactivated or
 * deleted since it was named is not filled in: the box stays empty and he picks, which is the same
 * place he was before. Silently filling an id the list does not hold would leave a bill addressed
 * to nobody, and the save would be refused with a message about a supplier he never chose.
 */
export const cashPurchaseSupplierFor = ({ mode, settingId, suppliers = [] } = {}) => {
  if (String(mode || "").trim().toUpperCase() !== "CASH") return null;
  const wanted = readCashPurchaseSupplierId(settingId);
  if (wanted === null) return null;
  const found = suppliers.find((supplier) => Number.parseInt(String(supplier?.id ?? ""), 10) === wanted);
  return found ? wanted : null;
};

/**
 * Should the box be filled in now?
 *
 * Only while it is empty. Switching to Cash after a supplier has been chosen leaves that supplier
 * alone: he answered the question already, and an answer the screen overwrites is worse than one
 * it never offered.
 */
export const shouldFillCashPurchaseSupplier = ({ mode, currentSupplierId } = {}) => (
  String(mode || "").trim().toUpperCase() === "CASH" && !String(currentSupplierId ?? "").trim()
);

/** Said on Purchase Entry under the supplier box, so a filled-in account says why it is there. */
export const cashPurchaseSupplierNote = (supplierName) => {
  const name = String(supplierName || "").trim();
  return name
    ? `${name} is the account you keep cash purchases under. Change it here if this one is different.`
    : "";
};
