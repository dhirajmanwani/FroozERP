/*
 * The cash actually left in the drawer for the days Sales History is showing.
 *
 * Sales History already said "Cash after expenses" -- cash sales less the cash expenses of the same
 * days. The owner's question (30 Dec 2026): *"cash after expense jo apn payment krte he usko less
 * nhi krta?"* -- money handed to a supplier in cash, a cash refund, cash carried to the bank, none
 * of it came off, so the figure was never the cash in hand.
 *
 * **Every figure here comes from the Cash Book's own answer** (`/reports/cash-book` over the same
 * dates), never from a second sum of the same movements. That is deliberate: a cash-in-hand figure
 * worked out here from sales, expenses and payments would agree with the Cash Book until the day a
 * new kind of cash movement is added to one and not the other, and then neither could be trusted.
 * `closing_cash` is the drawer's own figure, opening balance included.
 *
 * Nothing is ever shown as a tidy zero. A cash book that could not be read, one that the desktop
 * cannot work out offline, and a day on which no cash moved are three different answers.
 */

const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

const sumCashOut = (rows, matches) => round2(rows
  .filter((row) => matches(row))
  .reduce((sum, row) => sum + (finite(row?.payment_cash) || 0), 0));

/** A supplier's cash: a payment against pending bills, and cash handed over with the purchase. */
const isSupplierCash = (row) => String(row?.account_type || "").toUpperCase() === "SUPPLIER";

/** An expense paid in cash, wages included (the cash book marks a salary row EMPLOYEE). */
const isExpenseCash = (row) => ["EXPENSE", "EMPLOYEE"].includes(String(row?.account_type || "").toUpperCase());

/**
 * What the Cash Book says about the drawer over the days on screen.
 *
 * @returns {{narrowed: true}} when a filter narrows the days, so the cash figure would not be the
 *          day's cash at all; `{unknown: true, reason}` when the book could not be read; otherwise
 *          the breakdown, every amount in rupees.
 */
export const cashInHandBreakdown = ({ cashBook, loadError = "", offline = false, narrowed = false } = {}) => {
  if (narrowed) return { narrowed: true };
  if (loadError) return { unknown: true, reason: "FAILED" };
  if (offline) return { unknown: true, reason: "OFFLINE" };
  const rows = Array.isArray(cashBook?.rows) ? cashBook.rows : null;
  const opening = finite(cashBook?.opening_cash);
  const cashIn = finite(cashBook?.cash_receipts);
  const cashOut = finite(cashBook?.cash_payments);
  const closing = finite(cashBook?.closing_cash);
  if (!rows || opening === null || cashIn === null || cashOut === null || closing === null) {
    return { unknown: true, reason: "NOT_LOADED" };
  }
  const supplierCash = sumCashOut(rows, isSupplierCash);
  const expenseCash = sumCashOut(rows, isExpenseCash);
  const otherCash = round2(cashOut - supplierCash - expenseCash);
  return {
    opening: round2(opening),
    cashIn: round2(cashIn),
    cashOut: round2(cashOut),
    closing: round2(closing),
    supplierCash,
    expenseCash,
    // Cash refunds on returns, cash carried to the bank, owner's drawings: everything out of the
    // drawer that is neither a supplier nor an expense. Never negative on screen.
    otherCash: otherCash < 0 ? 0 : otherCash,
  };
};

/** Why the figure cannot be shown, in words the counter can act on. */
export const cashInHandUnavailableWords = (breakdown = {}) => {
  if (breakdown?.narrowed) return "Clear filters to see";
  if (breakdown?.reason === "OFFLINE") return "Needs internet";
  if (breakdown?.reason === "FAILED") return "Cash book did not load";
  return "Cash book not loaded";
};
