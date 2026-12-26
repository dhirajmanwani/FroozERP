"use strict";

/**
 * Paying one supplier in more than one way: part cash, part online (26 Dec 2026). The rules live
 * here, out of `server.js`, so `node:test` can drive them (`paymentSplit.test.js`). The same rules
 * are in `frontend/src/local/paymentSplit.js`, which Accounts -> Pay supplier uses to show the
 * split before it is saved; the two must agree to the paisa.
 *
 * A split is saved as one ordinary `supplier_payments` row per mode -- the rows the owner would
 * have typed by hand -- so each part lands in its own book and nothing downstream learns about
 * splits. No column, no migration.
 *
 * Where the payment is against a bill, the parts are recorded in order and only the last one can
 * clear it, so the rebate is earned exactly once, by the part that settles the bill.
 */

const SPLIT_PAYMENT_MODES = ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"];

const SPLIT_MODE_LABEL = {
  CASH: "Cash",
  UPI: "UPI",
  BANK_TRANSFER: "Bank Transfer",
  CHEQUE: "Cheque",
};

/** The label a mode is shown under, or the mode itself when it is one we do not name. */
const splitModeLabel = (mode) => SPLIT_MODE_LABEL[String(mode || "").toUpperCase()] || String(mode || "");

/** Every box empty, which is how a split starts. */
const emptySplitPayment = () => SPLIT_PAYMENT_MODES.reduce((all, mode) => ({ ...all, [mode]: "" }), {});

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const readAmount = (value) => {
  const text = String(value === undefined || value === null ? "" : value).trim();
  if (text === "") return { amount: 0, blank: true };
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount < 0) return { error: true };
  return { amount: roundMoney(amount), blank: false };
};

/** The boxes to draw, in a fixed order, each with what is typed in it now. */
const supplierSplitRows = (split = {}) => SPLIT_PAYMENT_MODES.map((mode) => ({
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
const readSplitPayment = ({ split = {}, total } = {}) => {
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
const describeSplitPayment = (rows = [], { money = (value) => `₹${Number(value).toFixed(2)}` } = {}) => rows
  .map((row) => `${money(row.amount)} ${splitModeLabel(row.mode)}`)
  .join(" + ");

module.exports = {
  SPLIT_PAYMENT_MODES,
  splitModeLabel,
  emptySplitPayment,
  supplierSplitRows,
  readSplitPayment,
  describeSplitPayment,
};
