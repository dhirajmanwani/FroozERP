"use strict";

/**
 * One bill per supplier per day (2 Dec 2026). The owner: "ek din ka bill ek supplier ka ... chahe
 * kisi ne b entry ki ho, ek hi din me usi supplier ka ek hi combine hokr bill banna chahiye." Two
 * staff entering goods from the same supplier on the same day made two bills, each with its own
 * payment entry.
 *
 * When a purchase is saved, `createPurchaseBillHandler` adds it to that day's open bill from the
 * same supplier at the same shop, whoever entered it. This module holds the rules for which bill
 * that is, kept out of `server.js` so `node:test` can drive them (`purchaseBillJoin.test.js`), and
 * the two queries that find it. The money of the joined bill is not here: it is priced again by
 * `priceCompletedPurchaseBill` in server.js, the same maths a new bill and an edit use.
 *
 * A bill can be joined when it is, against the new entry:
 *   - the same shop (company and branch; any counter, any staff), the same supplier, the same
 *     purchase date, and not cancelled;
 *   - the same bill status (a completed bill joins a completed bill, an arrival an arrival);
 *   - open: on credit (an arrival is PENDING_BILL), nothing paid on it (`paid_amount` 0) and no
 *     active supplier payment recorded against it in Accounts;
 *   - not a different supplier bill: when both carry a bill number and the numbers differ, they are
 *     two bills from the supplier and stay two.
 * The entry itself must be on credit (or an arrival). A "Paid now" entry always makes its own bill,
 * because its rebate and payment belong to that payment alone.
 *
 * Only new saves join. Bills already split before this change are left as they are.
 */

/** What an open bill of each status is stored as (`purchases.purchase_type`). */
const OPEN_BILL_TYPE = Object.freeze({ BILL_COMPLETED: "CREDIT", BILL_PENDING: "PENDING_BILL" });

/** Why a same-day bill from the supplier was not joined. */
const SEPARATE_BILL = Object.freeze({
  CANCELLED: "CANCELLED",
  NOT_SAME_SUPPLIER_DAY: "NOT_SAME_SUPPLIER_DAY",
  STATUS_DIFFERS: "STATUS_DIFFERS",
  PAID: "PAID",
  BILL_NUMBER_DIFFERS: "BILL_NUMBER_DIFFERS",
  ENTRY_PAID_NOW: "ENTRY_PAID_NOW",
});

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const upper = (value) => text(value).toUpperCase();
const sameId = (left, right) => text(left) !== "" && text(left) === text(right);
/** Company ids may both be absent (a legacy, unscoped write): absent matches absent. */
const sameOptionalId = (left, right) => text(left) === text(right);
const amountOf = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

/** A stored date (`Date` or text) as `YYYY-MM-DD`, read in the same way `toDateKey` does. */
const dayKey = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toLocaleDateString("en-CA");
  return text(value).slice(0, 10);
};

/** Bill numbers are compared without case or outer spaces: "a-12 " and "A-12" are the same bill. */
const billNumberKey = (value) => upper(value);

/**
 * The parts of a purchase entry the rules read, from `readPurchaseEntryPayload`'s shape.
 * `companyId` and `branchId` are the shop the bill is written for.
 */
const entryKey = (entry = {}) => ({
  companyId: entry.companyId,
  branchId: entry.branchId,
  supplierId: entry.supplierId,
  purchaseDate: dayKey(entry.purchaseDate),
  purchaseBillStatus: upper(entry.purchaseBillStatus) || "BILL_COMPLETED",
  purchaseType: upper(entry.purchaseType) || "CREDIT",
  billNumber: text(entry.billNumber),
});

/** True when the entry may be added to an open bill: on credit, or a stock arrival. */
const entryCanJoin = (entry = {}) => {
  const key = entryKey(entry);
  if (key.purchaseBillStatus === "BILL_PENDING") return true;
  return key.purchaseBillStatus === "BILL_COMPLETED" && key.purchaseType === "CREDIT";
};

/**
 * Why `bill` (a `purchases` row, with `active_bill_payments` counted) cannot take `entry`, or null
 * when it can. A payment count that is missing or not a number is not read as "no payments": the
 * bill is treated as paid, so an unknown never adds goods to a bill someone may have settled.
 */
const billJoinRefusal = (bill, entry = {}) => {
  if (!bill || typeof bill !== "object") return SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY;
  const key = entryKey(entry);
  if (upper(bill.purchase_status) === "CANCELLED") return SEPARATE_BILL.CANCELLED;
  if (
    !sameId(bill.supplier_id, key.supplierId)
    || !sameId(bill.branch_id, key.branchId)
    || !sameOptionalId(bill.company_id, key.companyId)
    || dayKey(bill.purchase_date) === ""
    || dayKey(bill.purchase_date) !== key.purchaseDate
  ) {
    return SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY;
  }
  const billStatus = upper(bill.purchase_bill_status) || "BILL_COMPLETED";
  if (billStatus !== key.purchaseBillStatus) return SEPARATE_BILL.STATUS_DIFFERS;
  const paid = amountOf(bill.paid_amount === null || bill.paid_amount === undefined ? 0 : bill.paid_amount);
  const payments = amountOf(bill.active_bill_payments);
  if (
    upper(bill.purchase_type) !== OPEN_BILL_TYPE[billStatus]
    || !Number.isFinite(paid) || paid > 0
    || !Number.isFinite(payments) || payments > 0
  ) {
    return SEPARATE_BILL.PAID;
  }
  const billNumber = billNumberKey(bill.bill_number);
  const entryNumber = billNumberKey(key.billNumber);
  if (billNumber && entryNumber && billNumber !== entryNumber) return SEPARATE_BILL.BILL_NUMBER_DIFFERS;
  return null;
};

/**
 * Which refusal explains a new bill best, nearest miss first: an open bill kept apart only by its
 * supplier bill number, then a bill of the same kind that is paid, then a bill of the other kind.
 */
const REASON_ORDER = [
  SEPARATE_BILL.ENTRY_PAID_NOW,
  SEPARATE_BILL.BILL_NUMBER_DIFFERS,
  SEPARATE_BILL.PAID,
  SEPARATE_BILL.STATUS_DIFFERS,
];

/**
 * The bill to add `entry` to, from the supplier's same-day bills at this shop.
 *
 * Returns `{ bill, reason, blockingBill }`:
 *   - `bill`: the bill to join, or null for a new bill. With several open bills (split before this
 *     change), the one with the entry's bill number, else the oldest.
 *   - `reason` / `blockingBill`: when a new bill is made although the supplier has a bill that day,
 *     why, and which bill; both null when there was simply no bill that day.
 */
const choosePurchaseBillToJoin = (bills = [], entry = {}) => {
  const sameDay = (Array.isArray(bills) ? bills : [])
    .map((bill) => ({ bill, refusal: billJoinRefusal(bill, entry) }))
    .filter(({ refusal }) => refusal !== SEPARATE_BILL.CANCELLED && refusal !== SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY)
    .sort((left, right) => Number(left.bill.id) - Number(right.bill.id));
  if (sameDay.length === 0) return { bill: null, reason: null, blockingBill: null };

  if (!entryCanJoin(entry)) {
    // A "Paid now" entry: said only when there is a bill it would otherwise have gone on.
    const wouldJoin = sameDay.find(({ refusal }) => refusal === null);
    return wouldJoin
      ? { bill: null, reason: SEPARATE_BILL.ENTRY_PAID_NOW, blockingBill: wouldJoin.bill }
      : { bill: null, reason: null, blockingBill: null };
  }

  const open = sameDay.filter(({ refusal }) => refusal === null);
  if (open.length > 0) {
    const entryNumber = billNumberKey(entryKey(entry).billNumber);
    const numbered = entryNumber ? open.find(({ bill }) => billNumberKey(bill.bill_number) === entryNumber) : null;
    return { bill: (numbered || open[0]).bill, reason: null, blockingBill: null };
  }

  for (const reason of REASON_ORDER) {
    const blocking = sameDay.find(({ refusal }) => refusal === reason);
    if (blocking) return { bill: null, reason, blockingBill: blocking.bill };
  }
  return { bill: null, reason: null, blockingBill: null };
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "today" when `date` is `today`, otherwise "on 1 Dec 2026". */
const dayWords = (date, today) => {
  const key = dayKey(date);
  if (key && key === dayKey(today)) return "today";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return "that day";
  return `on ${Number(match[3])} ${MONTHS[Number(match[2]) - 1] || match[2]} ${match[1]}`;
};

/**
 * Why a new bill was made although the supplier already had a bill that day, in the owner's words,
 * or null when no explanation is owed. `bill` is the bill that was not joined; `today` the server's
 * date key, to say "today" rather than a date.
 */
const separateBillReason = ({ reason, bill, today = "" } = {}) => {
  if (!reason || !bill) return null;
  const label = `Bill #${text(bill.id)}`;
  const day = dayWords(bill.purchase_date, today);
  switch (reason) {
    case SEPARATE_BILL.ENTRY_PAID_NOW:
      return `A bill paid now is kept on its own, so this is a new bill and not part of bill #${text(bill.id)} from this supplier ${day}.`;
    case SEPARATE_BILL.PAID:
      return `${label} from this supplier ${day} is already paid, so this is a new bill.`;
    case SEPARATE_BILL.BILL_NUMBER_DIFFERS:
      return `${label} from this supplier ${day} has a different supplier bill number (${text(bill.bill_number)}), so this is a new bill.`;
    case SEPARATE_BILL.STATUS_DIFFERS:
      return upper(bill.purchase_bill_status) === "BILL_PENDING"
        ? `${label} from this supplier ${day} is a stock arrival still waiting for its bill, so this is a new bill. To bill that arrival instead, use Complete bill in Bills.`
        : `${label} from this supplier ${day} is already a completed bill, so this stock arrival is a new bill.`;
    default:
      return null;
  }
};

/**
 * The key two saves for the same shop, supplier and day share, so the second waits for the first
 * (`pg_advisory_xact_lock`) and finds the bill it made instead of making another.
 */
const supplierDayLockKey = (entry = {}) => {
  const key = entryKey(entry);
  return `purchase-bill-day:${text(key.companyId) || "-"}:${text(key.branchId)}:${text(key.supplierId)}:${key.purchaseDate}`;
};

/**
 * Takes the shop+supplier+day lock, then locks and reads the supplier's bills for that day at this
 * shop. Two statements on purpose: the rows are locked first (`FOR UPDATE`, which also makes a
 * concurrent Pay Supplier against one of them wait or finish first), and only then read with their
 * payment count, so a payment committed while this save waited for the lock is seen.
 *
 * Returns the rows, each with `active_bill_payments` and `purchase_day` (`YYYY-MM-DD`).
 */
/**
 * The shop+supplier+day lock on its own, with no read.
 *
 * For a caller that must take this lock BEFORE it locks a bill row. Completing an arrival does: it
 * locks the arrival first and joins the day afterwards, and `lockSupplierDayBills` takes the
 * advisory lock and then the rows -- so one transaction holding the day lock and waiting for a row,
 * against another holding that row and waiting for the day lock, is a deadlock. Both orders have to
 * be the same order, and the lock-first order is the one every other caller already uses.
 */
const lockSupplierDay = async (client, entry = {}) => {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [supplierDayLockKey(entry)]);
};

const lockSupplierDayBills = async (client, entry = {}) => {
  const key = entryKey(entry);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [supplierDayLockKey(entry)]);
  const locked = await client.query(
    `SELECT id FROM purchases
     WHERE supplier_id = $1
       AND branch_id = $2
       AND company_id IS NOT DISTINCT FROM $3::INTEGER
       AND purchase_date = $4::DATE
       AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
     ORDER BY id
     FOR UPDATE`,
    [key.supplierId, key.branchId, key.companyId || null, key.purchaseDate]
  );
  const ids = locked.rows.map((row) => row.id);
  if (ids.length === 0) return [];
  const result = await client.query(
    `SELECT p.*, TO_CHAR(p.purchase_date, 'YYYY-MM-DD') AS purchase_day,
            (SELECT COUNT(*)::INTEGER FROM supplier_payments sp
              WHERE sp.purchase_id = p.id AND sp.cancelled IS NOT TRUE) AS active_bill_payments
     FROM purchases p
     WHERE p.id = ANY($1::INTEGER[])
     ORDER BY p.id`,
    [ids]
  );
  // The day is compared as text: a DATE read back through the driver is a local-midnight Date.
  return result.rows.map((row) => ({ ...row, purchase_date: row.purchase_day || row.purchase_date }));
};

/**
 * Joining a supplier's same-day bills that are already split (3 Dec 2026, `POST
 * /api/v3/purchases/join-day`). Before the one-bill-per-day rule, two staff made two bills; the
 * owner then had to pay them separately.
 *
 * The bills are the rows `lockSupplierDayBills` returns (one shop, one supplier, one day, not
 * cancelled). The target is the oldest open bill; every other bill must pass the same rules a new
 * entry would against it (`billJoinRefusal`), with the bill number carried forward: once a bill
 * with a supplier bill number is taken, another number stays apart. A completed bill and a stock
 * arrival are never joined together; the kind whose oldest open bill has something to join is
 * joined, oldest first.
 *
 * @returns {{target: object|null, absorbed: object[], leftOut: {bill: object, reason: string}[]}}
 */
const billAsEntry = (bill, billNumber) => {
  const status = upper(bill.purchase_bill_status) || "BILL_COMPLETED";
  return {
    companyId: bill.company_id,
    branchId: bill.branch_id,
    supplierId: bill.supplier_id,
    purchaseDate: bill.purchase_date,
    purchaseBillStatus: status,
    purchaseType: OPEN_BILL_TYPE[status] || "",
    billNumber,
  };
};

const planDayBillJoin = (bills = []) => {
  const sorted = (Array.isArray(bills) ? bills : []).slice().sort((left, right) => Number(left.id) - Number(right.id));
  const statusOf = (bill) => upper(bill.purchase_bill_status) || "BILL_COMPLETED";
  const plans = ["BILL_COMPLETED", "BILL_PENDING"].map((status) => {
    const ofStatus = sorted.filter((bill) => statusOf(bill) === status);
    const target = ofStatus.find((bill) => billJoinRefusal(bill, billAsEntry(bill, text(bill.bill_number))) === null);
    if (!target) return null;
    let number = text(target.bill_number);
    const absorbed = [];
    const reasons = new Map();
    for (const bill of ofStatus) {
      if (bill === target) continue;
      const refusal = billJoinRefusal(bill, billAsEntry(target, number));
      if (refusal === null) {
        absorbed.push(bill);
        if (!number && text(bill.bill_number)) number = text(bill.bill_number);
      } else {
        reasons.set(bill, refusal);
      }
    }
    return { target, absorbed, reasons };
  }).filter(Boolean);
  const byTarget = (left, right) => Number(left.target.id) - Number(right.target.id);
  const chosen = plans.filter((plan) => plan.absorbed.length > 0).sort(byTarget)[0] || plans.sort(byTarget)[0] || null;
  if (!chosen) {
    return {
      target: null,
      absorbed: [],
      leftOut: sorted.map((bill) => ({ bill, reason: billJoinRefusal(bill, billAsEntry(bill, text(bill.bill_number))) || SEPARATE_BILL.PAID })),
    };
  }
  const leftOut = sorted
    .filter((bill) => bill !== chosen.target && !chosen.absorbed.includes(bill))
    .map((bill) => ({
      bill,
      reason: statusOf(bill) !== statusOf(chosen.target) ? SEPARATE_BILL.STATUS_DIFFERS : chosen.reasons.get(bill) || SEPARATE_BILL.PAID,
    }));
  return { target: chosen.target, absorbed: chosen.absorbed, leftOut };
};

/** Why a bill was left out of a day's join, in the owner's words. */
const dayJoinLeftOutMessage = ({ reason, bill, target } = {}) => {
  const label = `Bill #${text(bill?.id)}`;
  const into = target ? ` bill #${text(target.id)}` : " the day's bill";
  switch (reason) {
    case SEPARATE_BILL.STATUS_DIFFERS:
      return upper(bill?.purchase_bill_status) === "BILL_PENDING"
        ? `${label} is a stock arrival still waiting for its bill, so it was not joined to${into}. Complete it in Bills first.`
        : `${label} is a completed bill, so it was not joined to the stock arrival${into}.`;
    case SEPARATE_BILL.PAID:
      return `${label} already has money paid on it, so it stays a separate bill.`;
    case SEPARATE_BILL.BILL_NUMBER_DIFFERS:
      return `${label} has a different supplier bill number (${text(bill?.bill_number)}), so it stays a separate bill.`;
    case SEPARATE_BILL.CANCELLED:
      return `${label} is cancelled.`;
    case "LINES_UNPAIRED":
      return `${label}'s fruits and stock lots do not match up, so it was left as it is.`;
    case SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY:
    default:
      return `${label} is not an open bill from this supplier on this day at this shop.`;
  }
};

module.exports = {
  OPEN_BILL_TYPE,
  SEPARATE_BILL,
  planDayBillJoin,
  dayJoinLeftOutMessage,
  entryCanJoin,
  billJoinRefusal,
  choosePurchaseBillToJoin,
  separateBillReason,
  supplierDayLockKey,
  lockSupplierDay,
  lockSupplierDayBills,
  dayWords,
};
