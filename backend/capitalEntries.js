/*
 * Money that is neither a sale, a purchase nor an expense: the owner's own money going in or
 * coming out, a loan, and a deposit paid for the shop.
 *
 * Before this existed the books had nowhere to put any of it. That is why the balance sheet's
 * "owner capital" was not a figure at all but a remainder worked backwards from everything else
 * (`totalAssets - supplierPayable - netProfit`), and why the day book had labels for "Owner
 * Capital" and "Drawings" that no row could ever carry.
 *
 * One table, the same shape as contra_entries, with the document type saying two things: which way
 * the money went, and what the entry is on the balance sheet. Everything in this file is the
 * single place those two facts are decided, so the cash book, the balance sheet, the day book, the
 * reports and the screen cannot disagree about them.
 *
 * Deliberately not here: money a customer or a tenant deposits WITH the shop (a liability, not an
 * asset) and petty cash held outside the main drawer. Petty cash needs a third cash line in the
 * cash book, which is a change to how cash is counted, not another document -- see
 * docs/accounting-engine-plan.md, Phase 7.
 */

/** Money in or money out, and what the balance sheet does with it. */
const CAPITAL_ENTRY_TYPES = {
  CAPITAL_IN: {
    label: "Capital Introduced",
    direction: "IN",
    effect: "EQUITY_UP",
    // What the day book calls it, which is how its "Owner Capital" label finally lights up.
    voucher: "Owner Capital",
    partyLabel: "Who put it in",
  },
  DRAWINGS: {
    label: "Owner Drawings",
    direction: "OUT",
    effect: "EQUITY_DOWN",
    voucher: "Drawings",
    partyLabel: "Who took it",
  },
  LOAN_RECEIVED: {
    label: "Loan Received",
    direction: "IN",
    effect: "LOAN_UP",
    voucher: "Loan Received",
    partyLabel: "Who gave the loan",
  },
  LOAN_REPAID: {
    label: "Loan Repaid",
    direction: "OUT",
    effect: "LOAN_DOWN",
    voucher: "Loan Repaid",
    partyLabel: "Who the loan is from",
    // The only type that may carry interest: the principal comes off the loan, the interest is a
    // cost of the period.
    allowsInterest: true,
  },
  DEPOSIT_PAID: {
    label: "Deposit Paid",
    direction: "OUT",
    effect: "DEPOSIT_UP",
    voucher: "Deposit Paid",
    partyLabel: "Who holds the deposit",
  },
  DEPOSIT_REFUNDED: {
    label: "Deposit Returned",
    direction: "IN",
    effect: "DEPOSIT_DOWN",
    voucher: "Deposit Returned",
    partyLabel: "Who returned it",
  },
};

const CAPITAL_ENTRY_TYPE_KEYS = Object.keys(CAPITAL_ENTRY_TYPES);

/** The types that bring money in, as a SQL list, so no query decides the direction for itself. */
const sqlList = (keys) => `(${keys.map((key) => `'${key}'`).join(", ")})`;
const CAPITAL_MONEY_IN_TYPES_SQL = sqlList(
  CAPITAL_ENTRY_TYPE_KEYS.filter((key) => CAPITAL_ENTRY_TYPES[key].direction === "IN")
);
/**
 * What the day book calls each one, as a SQL CASE over the given column, so its labels and this
 * file cannot drift apart.
 */
const capitalVoucherCaseSql = (column) => `CASE ${column} ${CAPITAL_ENTRY_TYPE_KEYS
  .map((key) => `WHEN '${key}' THEN '${CAPITAL_ENTRY_TYPES[key].voucher}'`)
  .join(" ")} ELSE 'Capital Entry' END`;
/** The live rows only: a cancelled entry stays on the register but counts nowhere. */
const CAPITAL_ENTRY_LIVE_SQL = "COALESCE(entry_status, 'ACTIVE') <> 'CANCELLED'";

const normalizeCapitalEntryType = (value) => String(value || "").trim().toUpperCase();

const isCapitalEntryType = (value) =>
  Object.prototype.hasOwnProperty.call(CAPITAL_ENTRY_TYPES, normalizeCapitalEntryType(value));

const capitalEntryType = (value) => CAPITAL_ENTRY_TYPES[normalizeCapitalEntryType(value)] || null;

/**
 * Validates what a new entry says, with a message a shopkeeper can act on. Returns
 * `{ error }` or the cleaned entry. Money is rounded to paise here, once.
 */
const readCapitalEntry = (body = {}, { round = (value) => Math.round(Number(value || 0) * 100) / 100 } = {}) => {
  const entryType = normalizeCapitalEntryType(body.entry_type);
  const definition = capitalEntryType(entryType);
  if (!definition) {
    return { error: "Choose what this entry is: capital put in, drawings, a loan, or a deposit." };
  }
  const amount = round(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: "Enter how much money moved." };
  }
  const interestRaw = round(body.interest_amount);
  const interest = Number.isFinite(interestRaw) && interestRaw > 0 ? interestRaw : 0;
  if (interest > 0 && !definition.allowsInterest) {
    return { error: `Interest belongs only on a loan repayment, not on ${definition.label.toLowerCase()}.` };
  }
  return { entryType, definition, amount, interest };
};

/**
 * The balance-sheet totals these documents produce, from rows of
 * `{ entry_type, amount, interest_amount }`. Cancelled rows must be filtered out before this is
 * called -- the caller's SQL does it, so one definition of "cancelled" lives in the query.
 *
 * `capitalIntroduced` and `drawings` are gross, because the owner wants to see both, not one
 * netted figure. `loansPayable` and `depositsReceivable` are net, because each is a balance.
 */
const capitalPositionFromRows = (rows = [], { round = (value) => Math.round(Number(value || 0) * 100) / 100 } = {}) => {
  const position = {
    capitalIntroduced: 0,
    drawings: 0,
    loansPayable: 0,
    depositsReceivable: 0,
    loanInterestPaid: 0,
  };
  for (const row of rows) {
    const definition = capitalEntryType(row?.entry_type);
    if (!definition) continue;
    const amount = Number(row?.amount || 0);
    position.loanInterestPaid += Number(row?.interest_amount || 0);
    if (definition.effect === "EQUITY_UP") position.capitalIntroduced += amount;
    if (definition.effect === "EQUITY_DOWN") position.drawings += amount;
    if (definition.effect === "LOAN_UP") position.loansPayable += amount;
    if (definition.effect === "LOAN_DOWN") position.loansPayable -= amount;
    if (definition.effect === "DEPOSIT_UP") position.depositsReceivable += amount;
    if (definition.effect === "DEPOSIT_DOWN") position.depositsReceivable -= amount;
  }
  return Object.fromEntries(Object.entries(position).map(([key, value]) => [key, round(value)]));
};

/** The money that left or reached the drawer, interest included. */
const capitalEntryCashAmount = (row = {}) =>
  Number(row.amount || 0) + Number(row.interest_amount || 0);

module.exports = {
  CAPITAL_ENTRY_LIVE_SQL,
  CAPITAL_ENTRY_TYPES,
  CAPITAL_MONEY_IN_TYPES_SQL,
  capitalVoucherCaseSql,
  CAPITAL_ENTRY_TYPE_KEYS,
  capitalEntryCashAmount,
  capitalEntryType,
  capitalPositionFromRows,
  isCapitalEntryType,
  normalizeCapitalEntryType,
  readCapitalEntry,
};
