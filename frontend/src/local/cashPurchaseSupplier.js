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
// - It is filled in on a CASH purchase only, and there the box is **locked**: the owner asked on
//   29 Dec 2026, seeing a real mandi firm chosen on a cash bill, "cash wale purchase me suppliers
//   k naam kese select kr paa rhe he". A cash purchase is not from a named firm, so the screen
//   stops offering the list rather than relying on him to leave it alone. The account itself is
//   changed in Settings, where it was named.
// - A bill already saved is never relabelled. Opening an old cash bill to edit or complete it
//   leaves its supplier as it stands, box and all: that bill's money sits on that ledger, and
//   moving it from a screen the person opened to fix a quantity would be a silent reassignment.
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
  "Every cash purchase is filed under this account, and the supplier box on a cash bill cannot be changed. Credit purchases are not affected. Bills already saved keep the supplier they were saved with.";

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
 * On a new cash entry, yes, even over a supplier already chosen: the box is locked from here on,
 * so leaving a mandi firm in it would show a name the person can no longer correct. Switching to
 * Cash is itself the answer to "whose bill is this".
 *
 * `editing` is a bill that already exists (being edited or completed). Those are left exactly as
 * they were saved -- see the note at the top of this file.
 */
export const shouldFillCashPurchaseSupplier = ({ mode, editing = false } = {}) => (
  String(mode || "").trim().toUpperCase() === "CASH" && editing !== true
);

/**
 * Is the supplier box fixed on this entry, and to which account?
 *
 * `{ locked: true, supplierId }` only when this is a new cash entry and Settings names an account
 * the supplier list still holds. Everything else -- credit, an older bill being edited, no account
 * named yet, an account since deactivated -- leaves the box as it has always been, open, because a
 * box locked to nothing would stop every cash purchase in the shop.
 */
export const cashPurchaseSupplierLock = ({ mode, settingId, suppliers = [], editing = false } = {}) => {
  if (editing === true) return { locked: false, supplierId: null };
  const supplierId = cashPurchaseSupplierFor({ mode, settingId, suppliers });
  return supplierId === null ? { locked: false, supplierId: null } : { locked: true, supplierId };
};

/**
 * Switching back to credit: should the account the screen filled in be taken out again?
 *
 * Yes, and only then. The cash account is the shop's own drawer, not a mandi firm, so leaving it
 * on a credit bill would file a debt against it; but a supplier the person chose themselves is
 * never removed, which is why this asks whether the screen is the one that put it there.
 */
export const shouldClearCashPurchaseSupplier = ({ mode, filledByScreen = false } = {}) => (
  filledByScreen === true && String(mode || "").trim().toUpperCase() !== "CASH"
);

/** Said on Purchase Entry under a locked box, so a name nobody can change says why it is there. */
export const cashPurchaseSupplierNote = (supplierName) => {
  const name = String(supplierName || "").trim();
  return name
    ? `Cash purchases are filed under ${name}. To use a different account, change it in Settings, Business Rules.`
    : "";
};

/**
 * Said under an open box on a cash entry when Settings names no usable account.
 *
 * Never silence: the shop is one setting away from the box filling itself, and a cash bill filed
 * under a mandi firm is exactly what this exists to stop. `missing` is an account that was named
 * and is no longer in the list -- a different sentence, because "not set" would send him looking
 * for a setting that is already there.
 */
export const cashPurchaseSupplierMissingNote = ({ mode, settingId, suppliers = [], editing = false } = {}) => {
  if (editing === true) return "";
  if (String(mode || "").trim().toUpperCase() !== "CASH") return "";
  if (cashPurchaseSupplierFor({ mode, settingId, suppliers }) !== null) return "";
  return readCashPurchaseSupplierId(settingId) === null
    ? "No account is named for cash purchases yet. Choose one in Settings, Business Rules, and it will fill itself in here."
    : "The account named for cash purchases is not in the supplier list any more. Choose it again in Settings, Business Rules.";
};
