import { canonicalInventoryId } from "./stockInventory.js";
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
  Object.freeze({ value: "COMPLETED", label: "Completed" }),
  Object.freeze({ value: "CANCELLED", label: "Cancelled" }),
]);

const text = (value) => String(value ?? "").trim();
const upper = (value) => text(value).toUpperCase();

/** "PENDING", "COMPLETED" or "CANCELLED" for one bill (its first row carries the header). */
export const purchaseFinderStatus = (bill) => {
  if (upper(bill?.purchase_status) === "CANCELLED") return "CANCELLED";
  return upper(bill?.purchase_bill_status) === "BILL_PENDING" ? "PENDING" : "COMPLETED";
};

const STATUS_WORDS = Object.freeze({ PENDING: "Bill pending", COMPLETED: "Completed", CANCELLED: "Cancelled" });
export const purchaseFinderStatusWords = (status) => STATUS_WORDS[status] || STATUS_WORDS.COMPLETED;

const lotOf = (row) => text(row?.lot_name || row?.item_lot_name);
const gradeOf = (row) => text(row?.lot_size || row?.item_lot_size);

/** Everything a person might type to find this bill, lower-cased. */
const searchableText = (bill) => {
  const words = [
    bill.supplier_name,
    bill.firm_name,
    bill.bill_number,
    bill.id,
    `#${text(bill.id)}`,
    bill.created_by_name,
    bill.remarks,
  ];
  for (const item of bill.items) words.push(item.product_name, lotOf(item), gradeOf(item));
  return words.map(text).filter(Boolean).join(" \u0001 ").toLowerCase();
};

/** True when every word typed is somewhere on the bill ("kela chotu" finds Chotu's kela). */
export const purchaseBillMatches = (bill, search) => {
  const words = text(search).toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = searchableText(bill);
  return words.every((word) => haystack.includes(word));
};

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
  const counts = { ALL: 0, PENDING: 0, COMPLETED: 0, CANCELLED: 0 };
  const bills = [];
  for (const bill of groupPurchaseBills(rows)) {
    const day = bill.purchase_date ? dateOf(bill.purchase_date) : "";
    if (from && (!day || day < from)) continue;
    if (to && (!day || day > to)) continue;
    if (!purchaseBillMatches(bill, search)) continue;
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
