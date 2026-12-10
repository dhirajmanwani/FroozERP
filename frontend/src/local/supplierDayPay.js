import { canonicalInventoryId } from "./stockInventory.js";
import { readManualRebate, roundMoney } from "./purchaseRebate.js";

/**
 * Pay Supplier (owner, 3 Dec 2026): "ek din ke bill ka payment ek supplier ka, chahe entry alag alag
 * ho, vo payment bhi poora ek hi bill me banega". Neeraj's "40 dana" and "50 dana" apples came on
 * one day as two entries, and each needed its own payment.
 *
 * In "Against bill" a supplier's open bills of one day (two or more) are offered together as one
 * choice. The server (`GET /accounts/supplier-day-bills`, `POST /accounts/payments` with
 * `purchase_ids`) clears every bill of the day with one payment, each with its own rebate.
 *
 * The rebate box (Owner/Admin): empty is the automatic rebate; a number is that rebate, whatever
 * the rules say (`manual_rebate`).
 */

export const DAY_CHOICE_PREFIX = "DAY:";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const dayKey = (value) => text(value).slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (key) => {
  const [year, month, day] = key.split("-");
  return month ? `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}` : key;
};

/** Is this "Against bill" value a whole day rather than one bill? */
export const isDayChoice = (value) => text(value).startsWith(DAY_CHOICE_PREFIX);
/** The day ("YYYY-MM-DD") a day choice names, or "". */
export const dayOfChoice = (value) => (isDayChoice(value) ? text(value).slice(DAY_CHOICE_PREFIX.length) : "");

/**
 * The days with two or more open bills, newest first, as choices for "Against bill":
 * `{ value: "DAY:2026-12-03", date, count, open, label: "All 2 bills of 3 Dec 2026 · open ₹4,500.00" }`.
 */
export const dayBillChoices = (bills, { money = (value) => `₹${roundMoney(value).toFixed(2)}` } = {}) => {
  const byDay = new Map();
  for (const bill of Array.isArray(bills) ? bills : []) {
    const key = dayKey(bill?.purchase_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || canonicalInventoryId(bill?.id) === "") continue;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(bill);
  }
  return [...byDay.entries()]
    .filter(([, rows]) => rows.length >= 2)
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, rows]) => {
      const open = roundMoney(rows.reduce((sum, bill) => sum + (Number(bill.open_amount) || 0), 0));
      return {
        value: `${DAY_CHOICE_PREFIX}${date}`,
        date,
        count: rows.length,
        open,
        billIds: rows.map((bill) => bill.id),
        label: `All ${rows.length} bills of ${shortDate(date)} · open ${money(open)}`,
      };
    });
};

/**
 * The rebate box read for a request: `{ send: false }` when empty (automatic), `{ send: true, amount }`
 * when typed, `{ error }` in words when it is not a number.
 */
export const readRebateBox = (value) => {
  const read = readManualRebate(value);
  if (read.error) return { send: false, amount: null, error: read.error.message };
  return read.given ? { send: true, amount: read.amount, error: "" } : { send: false, amount: null, error: "" };
};

/** The request body's extra keys for a payment against one day's bills. */
export const dayPaymentFields = ({ preview, rebateBox }) => {
  const box = readRebateBox(rebateBox);
  return {
    purchase_ids: (preview?.bills || []).map((bill) => bill.id ?? bill.purchase_id),
    ...(box.send ? { manual_rebate: box.amount } : {}),
  };
};

/**
 * One line under "Against bill" for a day: "2 bills, open ₹4,500.00. Pay ₹4,410.00: rebate ₹90.00."
 * `preview` is the answer of GET /accounts/supplier-day-bills.
 */
export const describeDayPreview = (preview, { money = (value) => `₹${roundMoney(value).toFixed(2)}` } = {}) => {
  if (!preview || !Array.isArray(preview.bills) || preview.bills.length === 0) return "";
  const rebate = roundMoney(preview.rebate_total);
  const rebateWords = rebate > 0 ? `${preview.rebate_manual ? "your rebate" : "rebate"} ${money(rebate)}` : "no rebate";
  return `${preview.bills.length} bills, open ${money(preview.open_total)}. Pay ${money(preview.amount_to_settle)} to clear them all: ${rebateWords}.`;
};

/** A day payment's answer as one receipt: the totals, under the first row's id. */
export const dayPaymentReceipt = (data) => {
  const rows = Array.isArray(data?.payments) ? data.payments : [];
  const first = rows[0] || {};
  return {
    ...first,
    payment_amount: roundMoney(data?.total_paid),
    amount: roundMoney(data?.total_paid),
    rebate_amount: roundMoney(data?.total_rebate),
    payment_group_id: data?.payment_group_id || null,
    bill_count: rows.length,
  };
};

/**
 * All purchases → "Join same-day bills": a supplier's bills of one day that the server can make one,
 * two or more, keyed `supplierId|day|status`. The server's rule (`backend/purchaseBillJoin.js`): the
 * same kind (two arrivals waiting for their bill, or two completed bills), and open: a completed bill
 * on credit with nothing paid on it. `bills` are `findPurchaseBills` rows (each with `day`, `status`).
 *
 * 4 Dec 2026: the list used to offer a pending bill with a completed one, and bills already paid;
 * the server refused them, so Join seemed to do nothing.
 *
 * 11 Dec 2026: two more of the server's conditions were still missing here, and both had the same
 * symptom -- the app offered a Join and the server answered 409, so the owner got an error for
 * pressing a button the app had put in front of him:
 *
 *   * **a live payment in Accounts against the bill** (`active_bill_payments`). This file used to
 *     say that was "only known to the server", but `GET /purchases` has carried the count for a
 *     while (`backend/server.js`, the `bill_payments` LATERAL). A known count above zero now
 *     excludes the bill. Missing stays unknown and excludes nothing -- the same rule as everywhere
 *     else here, and the server still refuses what it should.
 *   * **a differing supplier bill number.** Two bills each carrying a different number of the
 *     supplier's own are two bills and stay two. The server joins into one target and names the
 *     rest in `left_out`, so that is what this does: the first number seen in the group is the
 *     target's, and a bill whose own non-empty number differs is dropped from the offer. A bill
 *     with no number joins either way, exactly as on the server.
 */
const joinKind = (bill) => {
  const type = text(bill?.purchase_type).toUpperCase();
  if (bill?.status === "PENDING") return type === "" || type === "PENDING_BILL" ? "PENDING" : "";
  // A bill with its supplier's bill in is "RECEIVED" while money is still to pay on it, and
  // "COMPLETED" once fully paid (5 Dec 2026); a fully paid bill is never offered for joining.
  if (bill?.status !== "RECEIVED" || type !== "CREDIT") return "";
  const paid = Number(bill?.paid_amount);
  if (Number.isFinite(paid) && paid > 0.005) return "";
  // A payment raised in Accounts against this bill locks it just as "Paid now" does.
  const payments = Number(bill?.active_bill_payments);
  if (Number.isFinite(payments) && payments > 0) return "";
  return "COMPLETED";
};

/** The supplier's own bill number, as the server compares it: trimmed and upper-cased. */
const supplierBillNumber = (bill) => text(bill?.bill_number).toUpperCase();

export const joinableDayGroups = (bills) => {
  const groups = new Map();
  for (const bill of Array.isArray(bills) ? bills : []) {
    const kind = joinKind(bill);
    if (!kind) continue;
    const supplierId = canonicalInventoryId(bill.supplier_id ?? bill.items?.[0]?.supplier_id);
    const day = dayKey(bill.day || bill.purchase_date);
    if (!supplierId || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const key = `${supplierId}|${day}|${kind}`;
    if (!groups.has(key)) {
      groups.set(key, { key, supplierId, day, kind, supplierName: text(bill.supplier_name), billIds: [], billNumber: "" });
    }
    const group = groups.get(key);
    const number = supplierBillNumber(bill);
    // The first number seen is the target's, as on the server; a bill carrying a different one of
    // the supplier's own numbers is a different bill and is not offered.
    if (number && !group.billNumber) group.billNumber = number;
    if (number && group.billNumber && number !== group.billNumber) continue;
    group.billIds.push(bill.id);
  }
  for (const [key, group] of groups) {
    if (group.billIds.length < 2) groups.delete(key);
    else group.count = group.billIds.length;
  }
  return groups;
};

/** What the join answer says, in one line: "2 bills joined into bill #41." plus what was left out. */
export const describeJoinResult = (data) => {
  const joined = Array.isArray(data?.joined_bill_ids) ? data.joined_bill_ids.length : 0;
  const head = `${joined + 1} bills joined into bill #${text(data?.purchase_id) || "—"}. One payment now clears them.`;
  const left = (Array.isArray(data?.left_out) ? data.left_out : [])
    .map((row) => `Bill #${text(row?.id ?? row?.purchase_id)}: ${text(row?.message || row?.reason)}`)
    .filter((line) => !line.endsWith(": "));
  return left.length ? `${head} Not joined: ${left.join("; ")}.` : head;
};
