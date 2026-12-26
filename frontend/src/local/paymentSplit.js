/**
 * Paying one supplier in more than one way: part cash, part online (26 Dec 2026).
 *
 * The owner's ask: "kya me payment supplier ko mix payment mode me kr skta hu? matlab aada cash
 * aada online." Until now a supplier payment carried exactly one mode, so half-and-half had to be
 * typed as two separate payments.
 *
 * A split is not a new kind of payment. It is the two payments he would have typed by hand, taken
 * on one screen and saved together, so each part still lands in its own book: cash in the cash
 * book, UPI and bank in the bank. Nothing downstream learns about splits, which is why no column
 * and no migration are needed.
 *
 * These rules are mirrored line for line in `backend/paymentSplit.js`, which decides the money that
 * is actually saved. The two must agree to the paisa, or the screen shows one split and the books
 * record another.
 *
 *   1. Every part must be a readable amount of money, zero or more. An unreadable box is an error
 *      naming that box, never a silent 0.
 *   2. A part of 0 is simply not part of the payment; it is dropped, not saved as an empty row.
 *   3. At least two parts must carry money. One part alone is an ordinary single-mode payment, and
 *      saying so is kinder than saving a "split" that is not one.
 *   4. The parts must add up to the amount being paid, to the paisa. A short or over-long split is
 *      refused with both figures, because the difference is money.
 */

export const SPLIT_PAYMENT_MODES = ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"];

const SPLIT_MODE_LABEL = {
  CASH: "Cash",
  UPI: "UPI",
  BANK_TRANSFER: "Bank Transfer",
  CHEQUE: "Cheque",
};

/** The label a mode is shown under, or the mode itself when it is one we do not name. */
export const splitModeLabel = (mode) => SPLIT_MODE_LABEL[String(mode || "").toUpperCase()] || String(mode || "");

/** Every box empty, which is how a split starts. */
export const emptySplitPayment = () => SPLIT_PAYMENT_MODES.reduce((all, mode) => ({ ...all, [mode]: "" }), {});

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const readAmount = (value) => {
  const text = String(value === undefined || value === null ? "" : value).trim();
  if (text === "") return { amount: 0, blank: true };
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount < 0) return { error: true };
  return { amount: roundMoney(amount), blank: false };
};

/**
 * The boxes to draw, in a fixed order, each with what is typed in it now. Named for the supplier
 * side on purpose: the POS payment dialog has a split of its own in `posPaymentConfirmation.js`,
 * and App.jsx imports both.
 */
export const supplierSplitRows = (split = {}) => SPLIT_PAYMENT_MODES.map((mode) => ({
  mode,
  label: splitModeLabel(mode),
  value: String(split?.[mode] ?? ""),
}));

/**
 * The parts of a split, or why it cannot be saved.
 *
 * @returns {{rows: {mode: string, amount: number}[], error: string, errorMode: string}}
 *   `rows` is empty whenever `error` is set. `errorMode` names the box at fault, where one box is.
 */
export const readSplitPayment = ({ split = {}, total } = {}) => {
  const refuse = (error, errorMode = "") => ({ rows: [], error, errorMode });
  const billTotal = Number(total);
  if (!Number.isFinite(billTotal) || billTotal <= 0) {
    return refuse("Enter the amount being paid before splitting it.");
  }
  const rows = [];
  for (const mode of SPLIT_PAYMENT_MODES) {
    const read = readAmount(split?.[mode]);
    if (read.error) return refuse(`Enter a proper amount in ${splitModeLabel(mode)}, or leave it empty.`, mode);
    if (read.amount > 0) rows.push({ mode, amount: read.amount });
  }
  if (rows.length === 0) return refuse("Fill in at least two of the boxes to split this payment.");
  if (rows.length === 1) {
    return refuse(`Only ${splitModeLabel(rows[0].mode)} has an amount. Choose ${splitModeLabel(rows[0].mode)} as the mode instead of splitting.`, rows[0].mode);
  }
  const paid = roundMoney(rows.reduce((sum, row) => sum + row.amount, 0));
  const wanted = roundMoney(billTotal);
  if (Math.abs(paid - wanted) > 0.005) {
    const difference = roundMoney(Math.abs(wanted - paid));
    return refuse(paid < wanted
      ? `The parts come to ₹${paid.toFixed(2)} but the payment is ₹${wanted.toFixed(2)}. ₹${difference.toFixed(2)} is still to be put in a box.`
      : `The parts come to ₹${paid.toFixed(2)}, which is ₹${difference.toFixed(2)} more than the ₹${wanted.toFixed(2)} being paid.`);
  }
  return { rows, error: "", errorMode: "" };
};

/** "₹5,000.00 Cash + ₹5,000.00 UPI", for the line that confirms what will be saved. */
export const describeSplitPayment = (rows = [], { money = (value) => `₹${Number(value).toFixed(2)}` } = {}) => rows
  .map((row) => `${money(row.amount)} ${splitModeLabel(row.mode)}`)
  .join(" + ");
