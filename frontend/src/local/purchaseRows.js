/**
 * Purchase rows as `GET /purchases` sends them: one row per purchase item, each carrying its
 * bill's header fields (4 Oct 2026).
 *
 * A bill from the purchase cart holds several items. Screens that count bills or act on a bill
 * have to group the rows by bill first: counting rows counted every fruit as its own bill, and the
 * bill's net was shown again on every fruit's row.
 *
 * A bill with several items is completed and edited one line per fruit (`pendingCompletionLines`
 * and the helpers after it): Complete Bill takes a final rate for every fruit, and Edit (1 Dec
 * 2026) corrects any fruit's quantity, rate or lot, or takes a fruit off the bill. Cancel covers
 * every item; one fruit alone comes off through Edit, or `Cancel fruit` on a pending arrival.
 */

import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

const billKey = (row) => canonicalInventoryId(row?.id);

/** How many item rows each bill has, by canonical bill id. */
export const purchaseItemCounts = (rows = []) => {
  const counts = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = billKey(row);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
};

/**
 * The rows grouped into bills, in the order their first row appears. Each bill is the first row's
 * header fields plus `items` (every row of that bill) and `itemCount`.
 */
export const groupPurchaseBills = (rows = []) => {
  const bills = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = billKey(row);
    if (!key) continue;
    const bill = bills.get(key);
    if (bill) {
      bill.items.push(row);
      bill.itemCount += 1;
    } else {
      bills.set(key, { ...row, key, items: [row], itemCount: 1 });
    }
  }
  return [...bills.values()];
};

/** True when this line's fruit is marked to come off the bill. */
export const lineRemoved = (line) => line?.remove === true;

/**
 * The supplier this line's fruit is marked to move to, as a canonical id, or null (26 Dec 2026).
 *
 * The owner: "agar galti se koi product kisi aur k supplier me chala jaye ... jese 4-5 item he usme
 * 1-2 item dusre supplier k he." Taking the fruit off is no answer when its stock is already sold,
 * because that ends the lot; a move keeps the lot exactly as it is and only changes whose bill the
 * fruit sits on, so the kilos and every bill already cut from them stay untouched.
 */
export const lineMovedToSupplier = (line) => {
  const id = canonicalInventoryId(line?.move_to_supplier_id);
  return id ? id : null;
};

/** True when this fruit leaves the bill when it is saved, whether taken off or moved. */
export const lineLeavingBill = (line) => lineRemoved(line) || lineMovedToSupplier(line) !== null;

/**
 * The net to show on one item row. A one-item bill shows the bill's net as before. On a bill with
 * several items the bill's net would be repeated on every row, so the row shows its own item's net
 * when the server sent one, and nothing (null) when it did not -- never the whole bill's figure.
 */
export const purchaseRowNet = (row, itemCount) => {
  if (Number(itemCount) > 1) {
    // A pending arrival's items are stored with a net of 0 until the bill comes; 0 is not a price.
    if (row?.purchase_bill_status === "BILL_PENDING") return null;
    const itemNet = Number(row?.item_net_payable);
    return row?.item_net_payable !== null && row?.item_net_payable !== undefined && Number.isFinite(itemNet) ? itemNet : null;
  }
  // Unchanged for a one-item bill, including falling back to total_amount when net is 0.
  const net = Number(row?.net_payable || row?.total_amount || 0);
  return Number.isFinite(net) ? net : 0;
};

/**
 * The expected rate of one pending item. Each item row carries its own `purchase_rate` (the
 * expected rate it arrived at), while `expected_purchase_rate` is the bill header's average over
 * every item -- so a 2-fruit arrival at ₹40 and ₹100 showed both fruits "@ ₹60". The header
 * average is used only when the item has no rate of its own.
 */
export const pendingItemRate = (row) => {
  const itemRate = Number(row?.purchase_rate);
  if (row?.purchase_rate !== null && row?.purchase_rate !== undefined && row?.purchase_rate !== "" && Number.isFinite(itemRate) && itemRate > 0) return itemRate;
  const expected = Number(row?.expected_purchase_rate);
  return Number.isFinite(expected) ? expected : 0;
};

const finiteNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * One editable line per fruit for completing a pending arrival with several fruits, from that
 * bill's rows as `GET /purchases` sends them. The final rate starts at the rate the fruit arrived
 * at, as the one-fruit Complete Bill does.
 *
 * Returns `{ lines }`, or `{ error }` when a row has no `purchase_item_id` (a server older than
 * this screen): without it the server cannot tell the fruits apart, and guessing would price the
 * wrong one.
 */
export const pendingCompletionLines = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return { error: "This arrival's fruits could not be read. Reload All purchases and try again." };
  const lines = [];
  for (const row of list) {
    if (row?.purchase_item_id === null || row?.purchase_item_id === undefined || row?.purchase_item_id === "") {
      return { error: "This arrival's fruits could not be told apart, so it cannot be completed from here yet. Reload All purchases and try again; if it repeats, the server needs updating." };
    }
    const expectedRate = pendingItemRate(row);
    lines.push({
      purchase_item_id: row.purchase_item_id,
      product_id: row.product_id,
      product_name: row.product_name || "Fruit",
      unit: row.unit || "",
      origin_type: row.item_origin_type || row.origin_type || "LOCAL",
      lot_name: row.item_lot_name || row.lot_name || "",
      lot_size: row.item_lot_size || row.lot_size || "",
      quantity: String(row.quantity ?? ""),
      expected_rate: expectedRate,
      purchase_rate: expectedRate > 0 ? String(expectedRate) : "",
    });
  }
  return { lines };
};

/**
 * The first thing stopping these lines from being saved, in plain words, or "". A fruit marked to
 * come off needs no rate, but at least one fruit has to stay: a bill with none is cancelled instead.
 */
export const completionLinesProblem = (lines = [], { pending = false } = {}) => {
  if (!Array.isArray(lines) || lines.length === 0) return "This arrival has no fruits to complete.";
  if (lines.every(lineRemoved)) return "Every fruit is marked to come off. Keep at least one, or cancel the whole bill instead.";
  // Every fruit moved means the whole bill is under the wrong supplier, which Edit changes in one
  // step. The server refuses this too (`PURCHASE_LINES_ALL_MOVED`); said here it costs no round trip.
  if (lines.length > 0 && lines.every((line) => lineMovedToSupplier(line) !== null)) {
    return "Every fruit is marked to move, so the whole bill is under the wrong supplier. Change the supplier at the top of the bill instead.";
  }
  if (lines.every(lineLeavingBill)) return "Every fruit is marked to leave this bill. Keep at least one, or cancel the whole bill instead.";
  for (const line of lines) {
    // A fruit that is leaving -- taken off or moved to its own supplier's bill -- carries no rate
    // for this bill. A moved one keeps the quantity and rate it was saved with, untouched.
    if (lineLeavingBill(line)) continue;
    const quantity = finiteNumber(line?.quantity);
    if (quantity === null || quantity <= 0) return `Please enter quantity for ${line?.product_name || "every fruit"}`;
    // `pending`: correcting an arrival whose bill has not come (11 Dec 2026). The rate on such a
    // bill is the expected one -- an estimate, legitimately blank or zero until the bill arrives --
    // so demanding it would have blocked the very correction he opened the bill to make. A rate
    // typed in must still be a real number; the quantity is required either way, because that is
    // the stock already standing in the shop.
    const rate = finiteNumber(line?.purchase_rate);
    if (pending) {
      const given = line?.purchase_rate !== undefined && line?.purchase_rate !== null && String(line.purchase_rate).trim() !== "";
      if (given && (rate === null || rate < 0)) return `Please enter a valid expected rate for ${line?.product_name || "every fruit"}`;
      continue;
    }
    if (rate === null || rate <= 0) return `Please enter final purchase rate for ${line?.product_name || "every fruit"}`;
  }
  return "";
};

/**
 * The `items` the complete-bill and edit-lines routes take: one per fruit, named by its purchase
 * item id. A fruit marked to come off is sent as `{ purchase_item_id, remove: true }`, so the server
 * still sees every fruit of the bill named once.
 */
export const completionLinesPayload = (lines = []) => (Array.isArray(lines) ? lines : []).map((line) => (lineRemoved(line)
  ? { purchase_item_id: line.purchase_item_id, remove: true }
  : lineMovedToSupplier(line) !== null
  // A moved fruit is sent by name alone: the server moves the item and its lot exactly as stored,
  // so a quantity or a rate sent with it could only disagree with what is already there.
  ? { purchase_item_id: line.purchase_item_id, move_to_supplier_id: lineMovedToSupplier(line) }
  : {
    purchase_item_id: line.purchase_item_id,
    quantity: line.quantity,
    purchase_rate: line.purchase_rate,
    lot_name: line.lot_name,
    lot_size: line.lot_size,
  }));

/** The lines that stay on the bill, for its totals. A moved fruit is as gone as a taken-off one. */
export const keptLines = (lines = []) => (Array.isArray(lines) ? lines : []).filter((line) => !lineLeavingBill(line));

/**
 * Marks one fruit to come off the bill, or puts it back. `purchaseItemId` is compared as a
 * canonical id, never with Number(); every other line is returned as it was.
 */
export const toggleLineRemoved = (lines = [], purchaseItemId, remove) => (Array.isArray(lines) ? lines : []).map((line) => (
  canonicalInventoryId(line?.purchase_item_id) === canonicalInventoryId(purchaseItemId) ? { ...line, remove: Boolean(remove) } : line
));

/**
 * Marks one fruit to move to another supplier's bill, or puts it back (pass "" or null). Taking off
 * and moving are the two ways a fruit leaves a bill and they are never both set: the server refuses
 * a line that says both, and here picking one simply clears the other.
 */
export const toggleLineMoved = (lines = [], purchaseItemId, supplierId) => (Array.isArray(lines) ? lines : []).map((line) => {
  if (canonicalInventoryId(line?.purchase_item_id) !== canonicalInventoryId(purchaseItemId)) return line;
  const id = canonicalInventoryId(supplierId);
  if (!id) {
    const { move_to_supplier_id: _dropped, ...rest } = line;
    return rest;
  }
  return { ...line, move_to_supplier_id: id, remove: false };
});

/** What a row says about itself while it waits to be saved, or "". */
export const lineLeavingNote = (line, supplierName) => {
  if (lineRemoved(line)) return "Comes off this bill when you save";
  if (lineMovedToSupplier(line) === null) return "";
  return supplierName
    ? `Moves to ${supplierName}'s own bill when you save`
    : "Moves to another supplier's own bill when you save";
};

/**
 * The money one Purchase History row stands for.
 *
 * A one-item bill's row is the bill, so it keeps the bill's figures exactly as before. On a bill
 * with several items every row carries the whole bill's header, so summing rows counted the bill
 * once per fruit. Such a row now shows its own item's gross, charges, rebate and net, and a share
 * of what was paid in proportion to its net, so the rows of one bill add up to that bill.
 */
export const purchaseHistoryAmounts = (row, itemCount) => {
  const amount = (value) => finiteNumber(value) ?? 0;
  if (!(Number(itemCount) > 1)) {
    const charges = amount(row?.mandi_tax_amount) + amount(row?.freight_charges) + amount(row?.labour_charges) + amount(row?.other_charges);
    const basic = amount(row?.item_basic_amount) || amount(row?.quantity) * amount(row?.purchase_rate || row?.expected_purchase_rate);
    return {
      gross: amount(row?.gross_amount) || basic + charges,
      charges,
      rebate: amount(row?.rebate_amount),
      net: Number(row?.net_payable || row?.item_net_payable || 0) || 0,
      paid: amount(row?.paid_amount),
      balance: amount(row?.balance_amount),
    };
  }
  const charges = amount(row?.item_mandi_tax_amount) + amount(row?.item_freight_charges) + amount(row?.item_labour_charges) + amount(row?.item_other_charges);
  const basic = amount(row?.item_basic_amount) || amount(row?.quantity) * amount(row?.purchase_rate);
  const net = amount(row?.item_net_payable);
  const billNet = amount(row?.net_payable);
  const share = billNet > 0 ? net / billNet : 0;
  const paid = amount(row?.paid_amount) * share;
  return {
    gross: basic + charges,
    charges,
    rebate: amount(row?.item_rebate_amount),
    net,
    paid,
    balance: amount(row?.balance_amount) * share,
  };
};

/**
 * What Purchase Entry does with its form after a save went through.
 *
 * - `RESET_FORM`: the whole form goes back to a new, empty bill. Always after an edit or a pending
 *   bill's completion: the purchase being edited is finished with. Keeping its id made the next
 *   "Save" quietly send a PUT to the same old purchase instead of creating a new one.
 * - `CLEAR_ITEMS`: a forgotten item was added in amendment mode; the date and supplier stay picked
 *   so another forgotten item can follow. Since 2 Dec 2026 the server adds it to that day's open
 *   bill from the supplier (`supplierDayBillToJoin` below); a paid bill still gets a new one.
 */
export const PURCHASE_FORM_AFTER_SAVE = Object.freeze({ RESET_FORM: "RESET_FORM", CLEAR_ITEMS: "CLEAR_ITEMS" });

export const purchaseFormAfterSave = ({ wasEditing = false, amendmentMode = false } = {}) => (
  amendmentMode && !wasEditing ? PURCHASE_FORM_AFTER_SAVE.CLEAR_ITEMS : PURCHASE_FORM_AFTER_SAVE.RESET_FORM
);

/** What an open bill of each status is stored as: on credit, or an arrival with its bill to follow. */
const OPEN_BILL_TYPE = Object.freeze({ BILL_COMPLETED: "CREDIT", BILL_PENDING: "PENDING_BILL" });
const upperText = (value) => String(value ?? "").trim().toUpperCase();
/** 0 is a real amount here, so a missing or unreadable one is never read as 0. */
const knownZero = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value)) && Number(value) === 0;

/**
 * The open bill a new purchase entry will be added to, for Purchase Entry's "Will be added to
 * bill #X" note, or null (one bill per supplier per day, 2 Dec 2026).
 *
 * A preview of what the server decides on save (`backend/purchaseBillJoin.js`, which the server
 * alone applies): the same supplier and date in this shop's list (`GET /purchases` is already this
 * shop's), not cancelled, the same bill status, on credit with nothing paid and no payment against
 * it in Accounts, and no different supplier bill number. A "Paid now" entry joins nothing. With
 * several open bills, the one with the entry's bill number, else the oldest.
 *
 * Null when a bill cannot say whether it was paid (`active_bill_payments` missing, as in the rows
 * this computer lists while offline), so the note never promises what nobody knows.
 * `dateOf` turns a stored date into a day key (the screen's `toDateKey`).
 */
export const supplierDayBillToJoin = (rows = [], {
  supplierId,
  purchaseDate,
  billStatus = "BILL_COMPLETED",
  purchaseType = "CREDIT",
  billNumber = "",
  dateOf = (value) => String(value || "").slice(0, 10),
} = {}) => {
  const status = upperText(billStatus) || "BILL_COMPLETED";
  if (!canonicalInventoryId(supplierId) || !purchaseDate) return null;
  if (status !== "BILL_PENDING" && !(status === "BILL_COMPLETED" && upperText(purchaseType) === "CREDIT")) return null;
  const entryNumber = upperText(billNumber);
  const open = groupPurchaseBills(rows).filter((bill) => (
    inventoryIdsEqual(bill.supplier_id, supplierId)
    && bill.purchase_date && dateOf(bill.purchase_date) === purchaseDate
    && upperText(bill.purchase_status) !== "CANCELLED"
    && (upperText(bill.purchase_bill_status) || "BILL_COMPLETED") === status
    && upperText(bill.purchase_type) === OPEN_BILL_TYPE[status]
    && knownZero(bill.paid_amount)
    && knownZero(bill.active_bill_payments)
    && !(upperText(bill.bill_number) && entryNumber && upperText(bill.bill_number) !== entryNumber)
  ));
  if (open.length === 0) return null;
  const numbered = entryNumber ? open.find((bill) => upperText(bill.bill_number) === entryNumber) : null;
  // The list is newest first, so the oldest open bill is the last one.
  const chosen = numbered || open[open.length - 1];
  return { id: chosen.id, bill_number: chosen.bill_number || "" };
};

/**
 * Supplier bills grouped by supplier, for the Bills screen's Pending and Completed lists.
 *
 * `bills` are `groupPurchaseBills` entries; `valueOf(bill)` is the money a bill counts for (an
 * estimate for a pending arrival, the net payable for a completed bill). Suppliers come back in
 * name order, and each supplier's bills newest first so the bill just entered is at the top.
 */
/**
 * Bills (from `groupPurchaseBills`) grouped by supplier for the Bills screen: one row per supplier
 * with its first and last bill date, bill and item counts and value, and its bills newest first.
 * Pending and completed bills both use it; only the value differs (estimated for a pending bill,
 * the bill's net for a completed one), so the caller passes `amountOf`. `dateOf` turns a stored
 * date into a day key (the screen's `toDateKey`, which reads a timestamp in local time).
 */
export const billsBySupplier = (bills = [], { amountOf = () => 0, dateOf = (value) => String(value || "").slice(0, 10) } = {}) => {
  const groups = new Map();
  for (const bill of Array.isArray(bills) ? bills : []) {
    const key = String(bill?.supplier_id || bill?.supplier_name || "UNKNOWN");
    const date = bill?.purchase_date ? dateOf(bill.purchase_date) : "";
    const group = groups.get(key) || {
      key,
      supplier_id: bill?.supplier_id,
      supplier_name: bill?.supplier_name || "Unknown supplier",
      from: date,
      to: date,
      billCount: 0,
      itemCount: 0,
      value: 0,
      rows: [],
    };
    if (date && (!group.from || date < group.from)) group.from = date;
    if (date && (!group.to || date > group.to)) group.to = date;
    group.billCount += 1;
    group.itemCount += Number(bill?.itemCount) || 0;
    const value = Number(amountOf(bill));
    group.value += Number.isFinite(value) ? value : 0;
    group.rows.push({ bill, date });
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      value: Math.round(group.value * 100) / 100,
      rows: group.rows
        .sort((left, right) => right.date.localeCompare(left.date) || Number(right.bill?.id || 0) - Number(left.bill?.id || 0))
        .map(({ bill }) => bill),
    }))
    .sort((left, right) => left.supplier_name.localeCompare(right.supplier_name));
};

/**
 * Why this purchase bill cannot be corrected, in the words the screen shows, or "" when it can.
 *
 * ## Why it exists
 *
 * The owner: "purchase me edit bill ka option grey kiya hua he. esa kyu aur vo hona chahiye na."
 * The button was greyed in two cases and only one of them said why -- a cancelled bill went grey
 * with no note and no tooltip, which is a dead control with no explanation. A rule nobody can read
 * is indistinguishable from a bug, and he was right to ask.
 *
 * Three reasons, most final first:
 *
 * 1. **Cancelled.** Nothing on it can change; a correction would be a new entry.
 * 2. **A pending arrival carrying several fruits.** `updatePurchaseHandler` rewrites a bill as one
 *    line, so running it here would take the bill's other fruits off it. Complete bill handles
 *    every line, which is why it is the way in -- a real constraint, not an oversight.
 * 3. **A payment in Accounts against the bill.** The server refuses that save
 *    (`PURCHASE_HAS_BILL_PAYMENTS`), so it is said before the press instead of after it.
 *
 * `active_bill_payments` is missing on the rows this computer lists while offline. Missing is
 * unknown, not zero, and an unknown never blocks: this note says what is so, and nothing a bill
 * cannot say. The server still refuses on save, which is where the authority belongs.
 */
// `itemCount` is still taken, and both callers still pass it: the count was the one thing that
// decided this answer until today, and the next reason to refuse an edit is likely to need it
// again. Named with the underscore lint asks for on an argument nothing reads.
export const purchaseEditRefusal = (bill, { itemCount: _itemCount = 1 } = {}) => {
  if (upperText(bill?.purchase_status) === "CANCELLED") {
    return "This bill is cancelled. Nothing on it can be changed — enter a fresh purchase instead.";
  }
  // A pending arrival with several fruits used to be sent to "Bill received" here, because Edit
  // once rewrote a bill as a single line and would have taken the other fruits off it. That has
  // not been true since 11 Dec 2026: `editPurchase` prepares one line per fruit and the save goes
  // to the lines route, which the server corrects as a pending arrival
  // (`rewritePendingArrivalLines`) without completing it. The grey button was the last thing still
  // standing in the way -- and "Bill received" is no answer when the bill has not come (owner,
  // 26 Dec 2026: "edit bill hi band tha", on a 6-fruit pending bill whose fruit he needed to move
  // to another supplier).
  const payments = bill?.active_bill_payments;
  const known = payments !== null && payments !== undefined && payments !== "" && Number.isFinite(Number(payments));
  if (known && Number(payments) > 0) {
    return "A payment in Accounts is against this bill. Cancel that payment first, then correct the bill.";
  }
  return "";
};
