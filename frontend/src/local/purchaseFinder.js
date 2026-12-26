import { canonicalInventoryId } from "./stockInventory.js";
import { filterBySearch, matchesSearch } from "./searchMatch.js";
import { groupPurchaseBills, pendingItemRate } from "./purchaseRows.js";
import { MISSING_VALUE } from "./productMaster.js";
import { formatQuantityWithUnit } from "./stockScreens.js";

/**
 * Purchases in one place (3 Dec 2026). The owner spent a long time finding one entry across Bills,
 * Purchase History and Earlier purchases, each with its own filters, and chose to have them in one
 * screen: one search box over every purchase, its status as plain chips, the bill list under it.
 *
 * The list is the purchases this screen already holds (`GET /purchases`, the newest rows) and,
 * while a search or date is typed, the bills the server finds over every purchase
 * (`GET /purchases?search=&from=&to=`, `backend/purchaseSearch.js`). Cancelled bills are listed
 * under their own chip, never dropped, so a wrong or cancelled entry is found instead of looking lost.
 */

export const PURCHASE_FINDER_STATUSES = Object.freeze([
  Object.freeze({ value: "ALL", label: "All" }),
  Object.freeze({ value: "PENDING", label: "Bill pending" }),
  Object.freeze({ value: "RECEIVED", label: "Bill received" }),
  Object.freeze({ value: "COMPLETED", label: "Completed (paid)" }),
  Object.freeze({ value: "CANCELLED", label: "Cancelled" }),
]);

const text = (value) => String(value ?? "").trim();
const upper = (value) => text(value).toUpperCase();

const finiteOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * What is still to pay on a bill: a number (0 = fully paid), or null when it cannot be told (the
 * list came from this computer while offline, or the server could not read the supplier's bills).
 * `bill_open_amount` comes from `GET /purchases`.
 */
export const purchaseBillOpenAmount = (bill) => finiteOrNull(bill?.bill_open_amount);

/**
 * "PENDING", "RECEIVED", "COMPLETED" or "CANCELLED" for one bill (its first row carries the header).
 *
 * Three steps (5 Dec 2026, the owner: "complete bill ka matlab hota hai ki jo payment liya vo poora
 * ho gaya"): Bill pending = the fruit came, the supplier's bill has not; Bill received = the bill
 * is in, money is still to pay (or not known); Completed = fully paid. A bill whose payment cannot
 * be told stays "Bill received", never "Completed".
 */
export const purchaseFinderStatus = (bill) => {
  if (upper(bill?.purchase_status) === "CANCELLED") return "CANCELLED";
  if (upper(bill?.purchase_bill_status) === "BILL_PENDING") return "PENDING";
  return purchaseBillOpenAmount(bill) === 0 ? "COMPLETED" : "RECEIVED";
};

const STATUS_WORDS = Object.freeze({ PENDING: "Bill pending", RECEIVED: "Bill received", COMPLETED: "Completed (paid)", CANCELLED: "Cancelled" });
export const purchaseFinderStatusWords = (status) => STATUS_WORDS[status] || STATUS_WORDS.RECEIVED;

const rupees = (value) => `₹${Number(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The line under "Bill received": how much is left to pay, or that it is not known. */
export const purchaseBillPaymentNote = (bill) => {
  if (purchaseFinderStatus(bill) !== "RECEIVED") return "";
  const open = purchaseBillOpenAmount(bill);
  return open === null ? "Payment not known (offline or not loaded)" : `${rupees(open)} to pay`;
};

const lotOf = (row) => text(row?.lot_name || row?.item_lot_name);
const gradeOf = (row) => text(row?.lot_size || row?.item_lot_size);

/**
 * What a person might type to find this bill: what it is CALLED (supplier, firm, bill number, the
 * fruits on it) apart from what it merely carries (who entered it, remarks), so a typed word is
 * answered by the bills named for it before the ones that only mention it (local/searchMatch.js).
 */
export const purchaseBillSearchFields = (bill) => {
  const primary = [bill.supplier_name, bill.firm_name, bill.bill_number, bill.id, `#${text(bill.id)}`];
  for (const item of bill.items || []) primary.push(item.product_name, lotOf(item), gradeOf(item));
  return { primary, secondary: [bill.created_by_name, bill.remarks] };
};

/** True when every word typed is somewhere on the bill ("kela chotu" finds Chotu's kela). */
export const purchaseBillMatches = (bill, search) => matchesSearch(purchaseBillSearchFields(bill), search);

const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * The money a bill is listed at: a completed bill its net payable; an arrival waiting for its bill
 * an estimate (each fruit at the rate it arrived at); a cancelled one whichever it had. Null when it
 * cannot be told, never 0 in place of an unknown.
 */
const billValue = (bill) => {
  const pending = upper(bill.purchase_bill_status) === "BILL_PENDING";
  if (!pending) {
    const net = finite(bill.net_payable);
    if (net !== null) return { amount: net, estimate: false };
  }
  let total = 0;
  for (const item of bill.items) {
    const quantity = finite(item.quantity);
    const rate = pendingItemRate(item);
    if (quantity === null || !(rate > 0)) return { amount: null, estimate: true };
    total += quantity * rate;
  }
  return { amount: Math.round(total * 100) / 100, estimate: true };
};

/** "Singhada 10.5 Kg, Desi Kela 12 Kg". */
export const purchaseBillFruits = (bill) => (bill?.items || [])
  .map((item) => {
    const name = text(item.product_name) || "Fruit";
    const quantity = formatQuantityWithUnit(item.quantity, item.unit);
    return quantity && quantity !== MISSING_VALUE ? `${name} ${quantity}` : name;
  })
  .join(", ");

/**
 * The bills to list, newest first, and how many each status chip holds. The counts follow the
 * search and dates but not the chip itself, so every chip says what pressing it would show.
 */
export const findPurchaseBills = (rows = [], {
  search = "",
  status = "ALL",
  from = "",
  to = "",
  dateOf = (value) => String(value || "").slice(0, 10),
} = {}) => {
  const counts = { ALL: 0, PENDING: 0, RECEIVED: 0, COMPLETED: 0, CANCELLED: 0 };
  const bills = [];
  // The dates narrow first, then the search keeps only its best answers, so the chips count the
  // same bills the list shows.
  const inRange = groupPurchaseBills(rows).filter((bill) => {
    const day = bill.purchase_date ? dateOf(bill.purchase_date) : "";
    if (from && (!day || day < from)) return false;
    if (to && (!day || day > to)) return false;
    return true;
  });
  for (const bill of filterBySearch(inRange, search, purchaseBillSearchFields)) {
    const day = bill.purchase_date ? dateOf(bill.purchase_date) : "";
    const billStatus = purchaseFinderStatus(bill);
    counts.ALL += 1;
    counts[billStatus] += 1;
    if (status !== "ALL" && status !== billStatus) continue;
    const value = billValue(bill);
    bills.push({
      ...bill,
      day,
      status: billStatus,
      statusWords: purchaseFinderStatusWords(billStatus),
      paymentNote: purchaseBillPaymentNote(bill),
      fruits: purchaseBillFruits(bill),
      value: value.amount,
      valueIsEstimate: value.estimate,
    });
  }
  // Newest day first; within a day the order the server sent (newest entered first) is kept.
  bills.sort((left, right) => (left.day === right.day ? 0 : (left.day < right.day ? 1 : -1)));
  return { bills, counts };
};

/**
 * The screen's rows with a server search's rows folded in: a bill the search returned replaces the
 * screen's copy of it (the search sends every row of each bill), others are kept as they were.
 */
export const mergePurchaseRows = (loaded = [], found = []) => {
  const foundRows = Array.isArray(found) ? found : [];
  const foundBills = new Set(foundRows.map((row) => canonicalInventoryId(row?.id)).filter(Boolean));
  const kept = (Array.isArray(loaded) ? loaded : []).filter((row) => !foundBills.has(canonicalInventoryId(row?.id)));
  return [...kept, ...foundRows];
};

/** Whether what is typed asks the server to look through every purchase. */
export const wantsPurchaseSearch = ({ search = "", from = "", to = "" } = {}) => text(search).length >= 2 || Boolean(from) || Boolean(to);

/**
 * The one line under the search box that says what the list is: never a silent partial list.
 * `serverSearch` is `{ status: "idle" | "searching" | "ready" | "failed" | "offline", message, billCount }`.
 */
export const purchaseFinderNote = ({ searching = false, serverSearch = { status: "idle" }, billLimit = 200 } = {}) => {
  if (!searching) return { tone: "quiet", text: "Showing the latest purchases. Type a fruit, supplier, bill no. or lot to search every purchase." };
  switch (serverSearch.status) {
    case "searching":
      return { tone: "quiet", text: "Searching every purchase…" };
    case "failed":
      return { tone: "error", text: `Older purchases could not be searched${serverSearch.message ? ` (${serverSearch.message})` : ""}. Only the latest purchases are shown.` };
    case "offline":
      return { tone: "warning", text: "Offline: only the purchases on this computer are searched." };
    case "ready":
      return Number(serverSearch.billCount) >= billLimit
        ? { tone: "warning", text: `Showing the newest ${billLimit} matching bills. Add a date or another word to narrow it.` }
        : { tone: "quiet", text: "Searched every purchase." };
    default:
      return { tone: "quiet", text: "Searching every purchase…" };
  }
};
