import { canonicalInventoryId } from "./stockInventory.js";

/**
 * Purchase Entry's two choices, said so nobody has to guess (3 Dec 2026).
 *
 * The screen used to ask "Entry type: Bill in hand / Stock arrived, bill to follow" in a dropdown and
 * "Credit (pay later) / Paid now" in two pills, and never said what either did to the supplier's bill
 * for the day. A credit entry joins that supplier's open bill for the day (one bill per supplier per
 * day, `backend/purchaseBillJoin.js`) and a "Paid now" entry always makes its own, so an entry could
 * land on a bill number the person did not expect and look lost. Each choice now carries one line on
 * what it means, and the screen says before saving which bill the entry goes on.
 */
export const PURCHASE_ENTRY_KINDS = Object.freeze([
  Object.freeze({
    value: "BILL_COMPLETED",
    title: "Bill received",
    help: "The supplier's bill is in hand. Enter the final rates now.",
  }),
  Object.freeze({
    value: "BILL_PENDING",
    title: "Goods arrived, bill later",
    help: "Enter the quantities now. Rates are filled in from All purchases when the bill comes.",
  }),
]);

export const PURCHASE_PAYMENT_CHOICES = Object.freeze([
  Object.freeze({
    value: "CREDIT",
    title: "Pay later",
    help: "Credit. The amount is added to what you owe this supplier.",
  }),
  Object.freeze({
    value: "CASH",
    title: "Paid now",
    help: "Enter what you paid. Anything left unpaid stays owed.",
  }),
]);

const text = (value) => String(value ?? "").trim();

/**
 * The one line under the supplier and date that says which bill this entry goes on, or null when
 * there is nothing to say yet (no supplier or no date, or a saved purchase being corrected).
 *
 * `joinPreview` is `supplierDayBillToJoin`'s answer from the purchases on screen: the server decides
 * on save and says what it did, so this is worded as what will happen, never as done. `dateLabel` is
 * the date as the screen shows it.
 *
 * `offline` is why there is a fourth answer. While the cloud is out of reach the purchases on screen
 * are this device's own queued entries, which carry neither `paid_amount` nor the payment count the
 * preview needs, so `supplierDayBillToJoin` returns null -- correctly, because nobody knows. Saying
 * "Starts a new bill" there was a promise the app could not keep: the entry is queued, the cloud
 * joins it to the day's bill on replay, and the owner had been told the opposite. Not knowing is now
 * said as not knowing.
 */
export const purchaseEntryDestination = ({
  editing = false,
  supplierId = "",
  supplierName = "",
  purchaseDate = "",
  dateLabel = "",
  billStatus = "BILL_COMPLETED",
  purchaseType = "CREDIT",
  joinPreview = null,
  offline = false,
} = {}) => {
  if (editing || !canonicalInventoryId(supplierId) || !text(purchaseDate)) return null;
  const supplier = text(supplierName);
  const from = supplier ? ` from ${supplier}` : "";
  const day = text(dateLabel) || text(purchaseDate);
  const pending = text(billStatus).toUpperCase() === "BILL_PENDING";
  const joinId = text(joinPreview?.id);
  if (joinId) {
    return {
      kind: "JOIN",
      title: `Goes on bill #${joinId}`,
      text: pending
        ? `Added to the arrival${from} already open for ${day}. One bill per supplier per day.`
        : `Added to the unpaid bill${from} already open for ${day}. One bill per supplier per day.`,
    };
  }
  if (!pending && text(purchaseType).toUpperCase() === "CASH") {
    return {
      kind: "NEW_PAID",
      title: "Starts its own bill",
      text: `A paid bill is never added to another one. It is saved as a new bill${from} for ${day}.`,
    };
  }
  // Queued on this computer, with no way to see the day's bills. Never promise either outcome.
  if (offline === true) {
    return {
      kind: "NEW_UNKNOWN",
      title: "Saved here for now",
      text: `This entry waits on this computer. When it reaches the cloud it joins the bill${from} for ${day} if one is already open, and starts a new one if not. The saved bill will say which.`,
    };
  }
  return {
    kind: "NEW",
    title: "Starts a new bill",
    text: pending
      ? `New arrival${from} for ${day}. Later entries${from} that day on "Goods arrived, bill later" join it.`
      : `New bill${from} for ${day}. Later "Pay later" entries${from} that day join it.`,
  };
};

const STATE_WORDS = Object.freeze({
  pending: "Waiting to send",
  queued: "Waiting to send",
  syncing: "Sending",
  failed: "Not sent, can be retried",
  conflict: "Clashes with the cloud, needs checking",
});

/** Whether a local purchase state still needs attention ("completed" means the cloud has it). */
const unsent = (state) => text(state).toLowerCase() !== "completed";

/**
 * Purchases saved on this computer that the cloud does not have yet, one per entry (an entry with
 * several fruits is several rows in SQLite, one per fruit).
 *
 * Read from this computer's own queue (`purchase_list_local`) whatever the connection: online, the
 * Purchase Entry list comes from the cloud alone, so an entry saved during a connection blip that
 * then failed to send used to vanish from the screen, though it was safe on this computer.
 */
export const unsentLocalPurchases = (rows = []) => {
  const entries = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const operationId = text(row?.operation_id);
    if (!operationId || !unsent(row?.sync_status)) continue;
    let entry = entries.get(operationId);
    if (!entry) {
      const state = text(row?.sync_status).toLowerCase();
      entry = {
        operation_id: operationId,
        reference: text(row?.provisional_reference) || text(row?.offline_purchase_ref) || operationId,
        purchase_date: row?.purchase_date || "",
        supplier_id: row?.supplier_id ?? "",
        bill_status: text(row?.purchase_bill_status).toUpperCase() || "BILL_COMPLETED",
        purchase_type: text(row?.purchase_type).toUpperCase() || "CREDIT",
        state,
        state_words: STATE_WORDS[state] || "Waiting to send",
        problem: state === "failed" || state === "conflict",
        last_error: text(row?.last_error),
        fruits: [],
      };
      entries.set(operationId, entry);
    }
    const name = text(row?.product_name);
    if (name && !entry.fruits.includes(name)) entry.fruits.push(name);
  }
  return Array.from(entries.values());
};

/** "Bill pending", "Paid", or "Credit", for one unsent entry. */
export const unsentPurchaseKind = (entry) => {
  if (entry?.bill_status === "BILL_PENDING") return "Goods arrived, bill later";
  return entry?.purchase_type === "CASH" ? "Bill received, paid now" : "Bill received, pay later";
};
