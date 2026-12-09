// Naming a supplier the cloud has never heard of, from a counter that cannot reach the cloud.
//
// "new supplier account b nhi bana paa rha tha." Adding a supplier is a cloud-only screen, so a
// purchase from a supplier this device has never seen could not be entered at all while the cloud
// was down -- the fruit was in the shop and the paperwork had to wait for the internet.
//
// The supplier now travels with the purchase: the queued bill carries a *name* instead of an id,
// and the cloud finds that name among this company's suppliers or creates it when the purchase is
// replayed. The supplier comes into existence because of the purchase, which is also the order the
// shop does it in.
//
// ## Why only while offline
//
// With the cloud up, Accounts is right there and asks for the mobile number, the firm, the opening
// balance -- a real account rather than a bare name. Offering a free-typed name as an everyday
// shortcut would quietly make that the normal way to add a supplier, and the shop would end up with
// a ledger of names and nothing else. It is a way past a closed door, not a second door.
//
// ## The risk this cannot remove
//
// Matching is by name, case- and space-insensitively. "Ramesh Traders" typed on Monday and "Ramesh
// Trader" typed on Tuesday are two different suppliers to any computer, and the shop's money is
// then split across two accounts. Nothing here can tell a typo from a different firm. What the app
// can do -- and does -- is say so when the cloud creates one, while fixing it is a minute's work.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/** The value the supplier box carries while a new name is being typed into it. */
export const NEW_SUPPLIER_CHOICE = "__NEW_SUPPLIER__";

/** The longest a supplier name may be, matching the cloud's own rule and the column it lands in. */
export const SUPPLIER_NAME_MAX_LENGTH = 160;

/** Only a counter that cannot reach the cloud is offered this. */
export const canNameNewSupplier = ({ offline = false } = {}) => offline === true;

/**
 * What a purchase should carry for its supplier.
 *
 * @returns {{supplierId: string, supplierName: string, error: string}}
 *   `error` is a sentence for the person, "" when the purchase may be saved. Exactly one of
 *   `supplierId` and `supplierName` is filled on the new-supplier path: sending a made-up id
 *   alongside the name would give the cloud two answers and let it pick the wrong one.
 */
export const resolvePurchaseSupplier = ({ choice = "", typedName = "", suppliers = [], offline = false } = {}) => {
  const blank = { supplierId: "", supplierName: "", error: "" };
  const chosen = text(choice);
  if (chosen === NEW_SUPPLIER_CHOICE) {
    if (!canNameNewSupplier({ offline })) {
      return { ...blank, error: "Add the supplier in Accounts — the cloud is reachable, so it can have a full account." };
    }
    const name = text(typedName);
    if (!name) return { ...blank, error: "Type the new supplier's name." };
    if (name.length > SUPPLIER_NAME_MAX_LENGTH) {
      return { ...blank, error: `A supplier name is at most ${SUPPLIER_NAME_MAX_LENGTH} characters.` };
    }
    const already = (Array.isArray(suppliers) ? suppliers : [])
      .find((supplier) => text(supplier?.supplier_name).toLowerCase() === name.toLowerCase());
    // Already on this device under that name: use the account that exists rather than asking the
    // cloud to decide, which is how a shop ends up with two ledgers for one supplier.
    if (already) return { ...blank, supplierId: text(already.id), supplierName: text(already.supplier_name) };
    return { ...blank, supplierName: name };
  }
  if (!chosen) return { ...blank, error: "Choose the supplier." };
  const known = (Array.isArray(suppliers) ? suppliers : []).find((supplier) => text(supplier?.id) === chosen);
  return { ...blank, supplierId: chosen, supplierName: text(known?.supplier_name) };
};

/** Said under the box, so nobody types a new name expecting a full account. */
export const NEW_SUPPLIER_HINT =
  "Only the name is saved now. When the internet returns this purchase creates the supplier, and you can fill in the mobile number and the rest in Accounts.";
