"use strict";

/**
 * One firm that is both our customer and our supplier (owner's request, 2 Dec 2026: "purchase aur
 * supplier me account ek hi chalaye ... jese vo mujse purchase b kar skta he toh vo muje maal bech
 * b toh skta he").
 *
 * ## The model
 *
 * The customer and the supplier stay two accounts, each with its own ledger, its own balance and
 * its own place in every gross total (receivable, payable, the balance sheet, payments due). The
 * owner links them in Accounts -- never automatically by name or mobile -- and the link adds three
 * things on top, all of them read-only views except the last:
 *
 *   - a combined figure, `party_net` = what they owe us - what we owe them (positive: they owe us);
 *   - a combined ledger, both ledgers merged by date with one running balance (+ they owe us);
 *   - a set-off: one customer receipt and one supplier payment of the same amount, mode `SET_OFF`,
 *     sharing a `set_off_ref`. No money moves, so a set-off is in no cash or bank figure anywhere;
 *     it only brings both balances down together.
 *
 * The rules live here, out of the route, so they can be tested without a database. The frontend
 * mirrors the display half in `frontend/src/local/partyLinks.js`.
 */

/** The payment mode of both halves of a set-off. Not in SUPPLIER_PAYMENT_MODES: never typed. */
const SET_OFF_PAYMENT_MODE = "SET_OFF";

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const finiteOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * What the pair comes to: receivable - payable, both as the account list shows them (a customer
 * advance is a negative receivable, and counts against us, as it should). Null when either side is
 * unknown -- an unknown balance is never read as zero.
 */
const partyNet = ({ receivable, payable } = {}) => {
  const theyOwe = finiteOrNull(receivable);
  const weOwe = finiteOrNull(payable);
  if (theyOwe === null || weOwe === null) return null;
  return roundMoney(theyOwe - weOwe);
};

/**
 * The most that can be settled against each other: the smaller of what they owe us and what we
 * owe them. An advance on either side owes nothing to settle, so it counts as 0. Null when either
 * side is unknown.
 */
const setOffLimit = ({ receivable, payable } = {}) => {
  const theyOwe = finiteOrNull(receivable);
  const weOwe = finiteOrNull(payable);
  if (theyOwe === null || weOwe === null) return null;
  return roundMoney(Math.max(0, Math.min(theyOwe, weOwe)));
};

const formatRupees = (value) => `₹${roundMoney(value).toFixed(2)}`;

/**
 * Decide a set-off of `amount` against the balances read at that moment (inside the settling
 * transaction, after the link and both accounts are locked).
 *
 * @returns {{ok: true, amount: number, limit: number, receivableAfter: number, payableAfter: number, net: number}
 *   | {ok: false, code: string, message: string, limit: number|null}}
 */
const decideSetOff = ({ amount, receivable, payable } = {}) => {
  const limit = setOffLimit({ receivable, payable });
  if (limit === null) {
    return { ok: false, code: "BALANCE_UNKNOWN", message: "The two balances could not be read, so nothing was settled. Try again.", limit: null };
  }
  const requested = finiteOrNull(amount);
  const rounded = requested === null ? null : roundMoney(requested);
  if (rounded === null || !(rounded > 0)) {
    return { ok: false, code: "INVALID_SET_OFF_AMOUNT", message: "Enter the amount to settle.", limit };
  }
  if (!(limit > 0)) {
    return {
      ok: false,
      code: "NOTHING_TO_SET_OFF",
      message: "Nothing to settle: one side owes nothing right now.",
      limit,
    };
  }
  if (rounded - limit > 0.005) {
    return {
      ok: false,
      code: "SET_OFF_TOO_LARGE",
      message: `At most ${formatRupees(limit)} can be settled: the smaller of what they owe us and what we owe them.`,
      limit,
    };
  }
  return {
    ok: true,
    amount: rounded,
    limit,
    receivableAfter: roundMoney(Number(receivable) - rounded),
    payableAfter: roundMoney(Number(payable) - rounded),
    // A set-off moves both sides by the same amount, so the net is unchanged.
    net: partyNet({ receivable, payable }),
  };
};

/** `PARTY-<linkId>` -> the link id, or null. */
const parsePartyAccountKey = (accountKey) => {
  const match = /^PARTY-(\d+)$/.exec(String(accountKey || "").trim());
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** The name the pair goes by: a firm name if either side has one, else the names themselves. */
const partyDisplayName = ({ customer = {}, supplier = {} } = {}) => {
  const firm = String(supplier.firm_name || customer.firm_name || "").trim();
  if (firm) return firm;
  const customerName = String(customer.customer_name || customer.account_name || "").trim();
  const supplierName = String(supplier.supplier_name || supplier.account_name || "").trim();
  if (customerName && supplierName && customerName.toLowerCase() !== supplierName.toLowerCase()) {
    return `${customerName} / ${supplierName}`;
  }
  return customerName || supplierName || "Same firm";
};

const OPENING = "Opening Balance";

/**
 * Both ledgers as one statement, in date order, with one running balance (+ they owe us).
 *
 * The customer ledger's debit (a sale) raises what they owe us and its credit (a receipt) lowers
 * it. The supplier ledger is the other way round from our side: its debit (a purchase) raises what
 * we owe them, so it is a credit here, and its credit (a payment or rebate) is a debit here. Each
 * row keeps its own side: "Sale/Receipt" or "Purchase/Payment".
 *
 * Opening balances come first (they are what each account was carried in at); after them, rows go
 * by date, then by when they were entered, then customer before supplier, then in the order each
 * ledger listed them.
 */
const mergePartyLedgers = ({ customerLedger = [], supplierLedger = [] } = {}) => {
  const rows = [];
  const add = (list, side) => {
    (Array.isArray(list) ? list : []).forEach((row, index) => {
      const debit = Number(row?.debit || 0);
      const credit = Number(row?.credit || 0);
      rows.push({
        side,
        index,
        opening: row?.transaction_type === OPENING,
        sortTime: row?.created_at ? new Date(row.created_at).getTime() : Number.NaN,
        row,
        partyDebit: side === "CUSTOMER" ? debit : credit,
        partyCredit: side === "CUSTOMER" ? credit : debit,
      });
    });
  };
  add(customerLedger, "CUSTOMER");
  add(supplierLedger, "SUPPLIER");
  rows.sort((left, right) => {
    if (left.opening !== right.opening) return left.opening ? -1 : 1;
    const leftDate = String(left.row?.date || "");
    const rightDate = String(right.row?.date || "");
    if (!left.opening && leftDate !== rightDate) return leftDate < rightDate ? -1 : 1;
    const leftTime = Number.isFinite(left.sortTime) ? left.sortTime : Number.POSITIVE_INFINITY;
    const rightTime = Number.isFinite(right.sortTime) ? right.sortTime : Number.POSITIVE_INFINITY;
    if (!left.opening && leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
    if (left.side !== right.side) return left.side === "CUSTOMER" ? -1 : 1;
    return left.index - right.index;
  });
  let balance = 0;
  return rows.map(({ side, row, partyDebit, partyCredit }) => {
    balance = roundMoney(balance + partyDebit - partyCredit);
    const { created_at: _createdAt, ...visible } = row || {};
    return {
      ...visible,
      side,
      side_label: side === "CUSTOMER" ? "Sale/Receipt" : "Purchase/Payment",
      debit: roundMoney(partyDebit),
      credit: roundMoney(partyCredit),
      balance,
    };
  });
};

module.exports = {
  SET_OFF_PAYMENT_MODE,
  partyNet,
  setOffLimit,
  decideSetOff,
  parsePartyAccountKey,
  partyDisplayName,
  mergePartyLedgers,
};
