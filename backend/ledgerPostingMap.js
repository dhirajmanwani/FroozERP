"use strict";

/*
 * What each document becomes, in debits and credits.
 *
 * `ledgerPosting.js` knows how to write a balanced entry. This file knows which accounts a bill,
 * a return or a receipt touches, and for how much. It is deliberately pure: every function here
 * takes a plain description of a document and returns journal lines, so the posting map can be
 * read and tested without a database, a request or a transaction.
 *
 * Three rules hold everywhere below:
 *
 * - **Every amount is whole paise**, converted once from the rupee NUMERIC the operational tables
 *   hold. Rounding each leg on its own is how a ledger ends up a paisa out, so one leg of each
 *   entry is always the remainder of the others rather than its own rounding.
 * - **The payment mode decides the account**, not the module. Cash, UPI, card, bank and credit
 *   are five different places the money sits, and a shop that cannot see UPI apart from cash
 *   cannot reconcile either.
 * - **A correction is a reversal.** Nothing here builds an "amended" entry. An edit is the old
 *   entry reversed and the new one posted, which is why these builders take the figures of one
 *   version of a document and nothing about any other.
 */

const { toPaise } = require("./ledgerPosting");

/** Which account the money sits in, by the mode the counter took it in. */
const PAYMENT_MODE_ACCOUNTS = Object.freeze({
  CASH: "CASH_IN_HAND",
  UPI: "UPI_CLEARING",
  CARD: "CARD_CLEARING",
  BANK_TRANSFER: "BANK",
  CREDIT: "CUSTOMER_RECEIVABLE",
});

/** Which account a refund leaves from, by the kind of refund the shop gave. */
const REFUND_TYPE_ACCOUNTS = Object.freeze({
  CASH_REFUND: "CASH_IN_HAND",
  UPI_REFUND: "UPI_CLEARING",
  // A credit note or a future adjustment does not move money: the customer is owed, so the shop's
  // receivable from them goes down (or their advance goes up, which is the same account's other
  // side in this chart until Phase 7 splits advances out).
  CREDIT_NOTE: "CUSTOMER_RECEIVABLE",
  FUTURE_ADJUSTMENT: "CUSTOMER_RECEIVABLE",
});

const paymentAccountFor = (mode) =>
  PAYMENT_MODE_ACCOUNTS[String(mode || "").trim().toUpperCase()] || null;

const refundAccountFor = (refundType) =>
  REFUND_TYPE_ACCOUNTS[String(refundType || "").trim().toUpperCase()] || null;

/** A line, with the zero side left off so `readJournalLines` sees exactly one side. */
const debit = (account, paise, extra = {}) => ({ account, debit_paise: paise, ...extra });
const credit = (account, paise, extra = {}) => ({ account, credit_paise: paise, ...extra });

/**
 * How a bill was actually paid, in paise, as a list of `{ account, paise }`.
 *
 * `sale_payments` carries one row per mode and never carries a CREDIT row, so the credit side of
 * a bill is whatever the bill's total is over what was paid. That is read from the figures, not
 * from `payment_mode`, because a MIXED bill's modes are only in the payments rows and a part-paid
 * bill is both paid and owed at once.
 */
const salePaymentLegs = ({ totalPaise, payments = [], paymentMode = null }) => {
  const legs = [];
  const unknownModes = [];
  let allocated = 0;
  for (const payment of payments) {
    const paise = toPaise(payment?.amount ?? payment?.amount_paise_source ?? 0);
    if (!paise) continue;
    const account = paymentAccountFor(payment?.mode ?? payment?.payment_mode);
    if (!account) {
      unknownModes.push(String(payment?.mode ?? payment?.payment_mode ?? "").trim() || "(blank)");
      continue;
    }
    allocated += paise;
    legs.push({ account, paise });
  }
  if (unknownModes.length > 0) {
    return { error: `This bill was taken in a way the ledger cannot place: ${unknownModes.join(", ")}.` };
  }

  // Whatever is not paid is owed. On a bill with no payment rows at all, that is the whole bill:
  // a plain credit sale, which is exactly how it should post.
  const owed = totalPaise - allocated;
  if (owed > 0) {
    legs.push({ account: "CUSTOMER_RECEIVABLE", paise: owed });
  } else if (owed < 0) {
    return {
      error: `This bill was paid more than it is worth, so the ledger cannot place ${-owed} paise of it.`,
    };
  }

  // A fully-credit bill with a single mode still has to name its account honestly.
  if (legs.length === 0 && paymentAccountFor(paymentMode)) {
    legs.push({ account: paymentAccountFor(paymentMode), paise: totalPaise });
  }
  return { legs };
};

/**
 * A bill: what the shop received against what it earned, and the stock it gave up.
 *
 * Revenue is deliberately the remainder: `total − other charges`. The P&L already treats POS
 * other charges as Other Income (PR #111) and the two must agree to the paisa, so the sales line
 * is derived from the bill's own total rather than rebuilt from gross, discount and tax -- which
 * is the arithmetic that disagreed in four places before.
 */
const saleEntryLines = ({
  totalAmount,
  otherChargesAmount = 0,
  totalCost = 0,
  payments = [],
  paymentMode = null,
  customerId = null,
} = {}) => {
  const totalPaise = toPaise(totalAmount);
  if (!Number.isInteger(totalPaise) || totalPaise < 0) {
    return { error: "This bill has no total the ledger can post." };
  }
  if (totalPaise === 0) return { lines: [] };

  const chargesPaise = Math.max(0, toPaise(otherChargesAmount) || 0);
  const revenuePaise = totalPaise - chargesPaise;
  if (revenuePaise < 0) {
    return { error: "This bill's other charges are more than the bill itself." };
  }

  const paid = salePaymentLegs({ totalPaise, payments, paymentMode });
  if (paid.error) return { error: paid.error };

  const party = customerId ? { party_type: "CUSTOMER", party_id: customerId } : {};
  const lines = paid.legs.map((leg) =>
    debit(leg.account, leg.paise, leg.account === "CUSTOMER_RECEIVABLE" ? party : {})
  );
  if (revenuePaise > 0) lines.push(credit("SALES", revenuePaise));
  if (chargesPaise > 0) lines.push(credit("OTHER_OPERATING_INCOME", chargesPaise));

  // The cost leg. Zero means the bill's cost is still provisional (a pending purchase has not
  // been priced), and a cost of nothing is not posted as nothing -- it is left for the entry that
  // prices it, so the ledger never carries a cost figure the bill itself does not have yet.
  const costPaise = Math.max(0, toPaise(totalCost) || 0);
  if (costPaise > 0) {
    lines.push(debit("COST_OF_GOODS_SOLD", costPaise));
    lines.push(credit("INVENTORY", costPaise));
  }
  return { lines };
};

/**
 * A sale return: revenue given back, and stock taken back.
 *
 * `SALES_RETURNS` is its own account rather than a debit to `SALES`, so the P&L can show what was
 * sold and what came back instead of a net figure nobody can check.
 */
const saleReturnEntryLines = ({
  totalReturnAmount,
  totalCostAmount = 0,
  refundType,
  customerId = null,
} = {}) => {
  const refundPaise = toPaise(totalReturnAmount);
  if (!Number.isInteger(refundPaise) || refundPaise < 0) {
    return { error: "This return has no amount the ledger can post." };
  }
  if (refundPaise === 0) return { lines: [] };

  const account = refundAccountFor(refundType);
  if (!account) {
    return { error: `This return was refunded in a way the ledger cannot place: ${refundType || "(blank)"}.` };
  }

  const party = customerId ? { party_type: "CUSTOMER", party_id: customerId } : {};
  const lines = [
    debit("SALES_RETURNS", refundPaise),
    credit(account, refundPaise, account === "CUSTOMER_RECEIVABLE" ? party : {}),
  ];

  const costPaise = Math.max(0, toPaise(totalCostAmount) || 0);
  if (costPaise > 0) {
    lines.push(debit("INVENTORY", costPaise));
    lines.push(credit("COST_OF_GOODS_SOLD", costPaise));
  }
  return { lines };
};

/**
 * A receipt from a customer: money in, receivable down.
 *
 * A discount or write-off given at the time of payment is not covered here. The operational
 * tables do not record one on a receipt, so inventing a line for it would be inventing a figure.
 */
const customerReceiptEntryLines = ({ amount, paymentMode, customerId = null } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise <= 0) {
    return { error: "This receipt has no amount the ledger can post." };
  }
  const account = paymentAccountFor(paymentMode);
  if (!account || account === "CUSTOMER_RECEIVABLE") {
    return { error: `This receipt was taken in a way the ledger cannot place: ${paymentMode || "(blank)"}.` };
  }
  const party = customerId ? { party_type: "CUSTOMER", party_id: customerId } : {};
  return {
    lines: [debit(account, paise), credit("CUSTOMER_RECEIVABLE", paise, party)],
  };
};

/**
 * A purchase bill: stock in at landed cost, against the supplier and whatever was paid at once.
 *
 * Inventory is valued at **net payable** -- goods plus mandi tax, freight, labour and crates, less
 * the rebate -- which is the same landed cost `inventory_batches.effective_cost_per_unit` already
 * carries, so the control account and the lots cannot disagree. The rebate taken at bill time is
 * therefore NOT income here: it reduced what the stock cost. The rebate earned by paying early is
 * a different thing and posts as income on the payment, which is also how the P&L already treats
 * the two (PR #111).
 *
 * An arrival whose bill has not come has no supplier liability yet and no priced cost, so it posts
 * nothing at all -- not a guess at a provisional value that the completion would then have to
 * restate.
 */
const purchaseEntryLines = ({
  netPayable,
  paidAmount = 0,
  supplierId = null,
  paymentMode = null,
} = {}) => {
  const netPaise = toPaise(netPayable);
  if (!Number.isInteger(netPaise) || netPaise < 0) {
    return { error: "This purchase bill has no net payable the ledger can post." };
  }
  if (netPaise === 0) return { lines: [] };

  const paidPaise = Math.max(0, toPaise(paidAmount) || 0);
  if (paidPaise > netPaise) {
    return { error: "This purchase bill was paid more than it is worth." };
  }
  const owedPaise = netPaise - paidPaise;

  const party = supplierId ? { party_type: "SUPPLIER", party_id: supplierId } : {};
  const lines = [debit("INVENTORY", netPaise)];
  if (owedPaise > 0) lines.push(credit("SUPPLIER_PAYABLE", owedPaise, party));
  if (paidPaise > 0) {
    const account = paymentAccountFor(paymentMode) || "CASH_IN_HAND";
    if (account === "CUSTOMER_RECEIVABLE") {
      return { error: `This purchase was paid in a way the ledger cannot place: ${paymentMode}.` };
    }
    lines.push(credit(account, paidPaise));
  }
  return { lines };
};

/**
 * A payment to a supplier: the payable goes down, money leaves, and a rebate earned by paying
 * early is income -- the only part of the payment that is not a movement of money.
 */
const supplierPaymentEntryLines = ({
  amount,
  rebateAmount = 0,
  paymentMode,
  supplierId = null,
} = {}) => {
  const paidPaise = toPaise(amount);
  if (!Number.isInteger(paidPaise) || paidPaise < 0) {
    return { error: "This payment has no amount the ledger can post." };
  }
  const rebatePaise = Math.max(0, toPaise(rebateAmount) || 0);
  if (paidPaise + rebatePaise === 0) return { lines: [] };

  const account = paymentAccountFor(paymentMode) || "CASH_IN_HAND";
  if (account === "CUSTOMER_RECEIVABLE") {
    return { error: `This payment was made in a way the ledger cannot place: ${paymentMode}.` };
  }
  const party = supplierId ? { party_type: "SUPPLIER", party_id: supplierId } : {};
  const lines = [debit("SUPPLIER_PAYABLE", paidPaise + rebatePaise, party)];
  if (paidPaise > 0) lines.push(credit(account, paidPaise));
  if (rebatePaise > 0) lines.push(credit("PURCHASE_REBATE_RECEIVED", rebatePaise));
  return { lines };
};

/** Waste: stock that left the lot and earned nothing, at what it cost. */
const wasteEntryLines = ({ costAmount } = {}) => {
  const paise = toPaise(costAmount);
  if (!Number.isInteger(paise) || paise < 0) {
    return { error: "This waste entry has no cost the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  return { lines: [debit("WASTAGE", paise), credit("INVENTORY", paise)] };
};

/**
 * Capital, drawings, loans and deposits -- the six documents `capitalEntries.js` defines.
 *
 * Only a loan repayment may carry interest, and only the interest is a cost: the principal is a
 * liability coming down, not money the shop has lost. That is the same split the one net-profit
 * formula already makes (PR #113), and the two must stay in step.
 */
const CAPITAL_ENTRY_POSTINGS = Object.freeze({
  CAPITAL_IN: { money: "IN", other: "OWNER_CAPITAL" },
  DRAWINGS: { money: "OUT", other: "OWNER_DRAWINGS" },
  LOAN_RECEIVED: { money: "IN", other: "LOANS_PAYABLE" },
  LOAN_REPAID: { money: "OUT", other: "LOANS_PAYABLE" },
  DEPOSIT_PAID: { money: "OUT", other: "DEPOSITS_RECEIVABLE" },
  DEPOSIT_REFUNDED: { money: "IN", other: "DEPOSITS_RECEIVABLE" },
});

const capitalEntryLines = ({ entryType, amount, interestAmount = 0, paymentMode } = {}) => {
  const posting = CAPITAL_ENTRY_POSTINGS[String(entryType || "").trim().toUpperCase()];
  if (!posting) {
    return { error: `The ledger does not know the entry type ${entryType || "(blank)"}.` };
  }
  const principalPaise = Math.max(0, toPaise(amount) || 0);
  const interestPaise = Math.max(0, toPaise(interestAmount) || 0);
  if (interestPaise > 0 && entryType !== "LOAN_REPAID") {
    return { error: "Only a loan repayment can carry interest." };
  }
  if (principalPaise + interestPaise === 0) return { lines: [] };

  const account = paymentAccountFor(paymentMode) || "CASH_IN_HAND";
  if (account === "CUSTOMER_RECEIVABLE") {
    return { error: `This entry was taken in a way the ledger cannot place: ${paymentMode}.` };
  }
  const moneyPaise = principalPaise + interestPaise;
  const lines = [];
  if (posting.money === "IN") {
    lines.push(debit(account, moneyPaise));
    lines.push(credit(posting.other, principalPaise));
  } else {
    lines.push(debit(posting.other, principalPaise));
    if (interestPaise > 0) lines.push(debit("INTEREST_EXPENSE", interestPaise));
    lines.push(credit(account, moneyPaise));
  }
  return { lines: lines.filter((line) => (line.debit_paise || 0) + (line.credit_paise || 0) > 0) };
};

/**
 * Which expense account a category belongs in.
 *
 * The categories are the shop's own list (Rent, Staff Salary, and so on), free text in the column,
 * so anything unrecognised lands in General Expenses rather than being refused: an expense the shop
 * has recorded is real money out, and a ledger that will not accept it is worse than one that files
 * it broadly. Packing material is expensed when it is bought, which is what the operational tables
 * already do -- it is not carried as packing stock on the balance sheet.
 */
const EXPENSE_CATEGORY_ACCOUNTS = Object.freeze({
  "RENT": "RENT_EXPENSE",
  "STAFF SALARY": "SALARY_EXPENSE",
  "SALARY": "SALARY_EXPENSE",
  "TRANSPORT": "FREIGHT_EXPENSE",
  "LOADING / HAMALI": "FREIGHT_EXPENSE",
  "LOADING/HAMALI": "FREIGHT_EXPENSE",
  "HAMALI": "FREIGHT_EXPENSE",
  "PACKING MATERIAL": "PACKING_CONSUMED",
});

const expenseAccountFor = (category) =>
  EXPENSE_CATEGORY_ACCOUNTS[String(category || "").trim().toUpperCase()] || "GENERAL_EXPENSES";

/** An expense: the cost on one side, the money that paid it on the other. */
const expenseEntryLines = ({ amount, category, paymentMode } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise < 0) {
    return { error: "This expense has no amount the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  const account = paymentAccountFor(paymentMode) || "CASH_IN_HAND";
  if (account === "CUSTOMER_RECEIVABLE") {
    return { error: `This expense was paid in a way the ledger cannot place: ${paymentMode}.` };
  }
  return { lines: [debit(expenseAccountFor(category), paise), credit(account, paise)] };
};

/**
 * Cash to bank, or bank to cash. No income, no cost: the same money in another place.
 *
 * The contra types are the shop's own: anything that moves money INTO the bank is a deposit, and
 * anything that takes it out is a withdrawal.
 */
const CONTRA_DEPOSIT_TYPES = Object.freeze(["CASH_TO_BANK", "DEPOSIT", "BANK_DEPOSIT"]);

const contraEntryLines = ({ contraType, amount } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise < 0) {
    return { error: "This entry has no amount the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  const type = String(contraType || "").trim().toUpperCase();
  const intoBank = CONTRA_DEPOSIT_TYPES.includes(type);
  const outOfBank = ["BANK_TO_CASH", "WITHDRAWAL", "BANK_WITHDRAWAL"].includes(type);
  if (!intoBank && !outOfBank) {
    return { error: `The ledger does not know the entry type ${contraType || "(blank)"}.` };
  }
  return intoBank
    ? { lines: [debit("BANK", paise), credit("CASH_IN_HAND", paise)] }
    : { lines: [debit("CASH_IN_HAND", paise), credit("BANK", paise)] };
};

module.exports = {
  CAPITAL_ENTRY_POSTINGS,
  CONTRA_DEPOSIT_TYPES,
  EXPENSE_CATEGORY_ACCOUNTS,
  PAYMENT_MODE_ACCOUNTS,
  REFUND_TYPE_ACCOUNTS,
  capitalEntryLines,
  contraEntryLines,
  customerReceiptEntryLines,
  expenseAccountFor,
  expenseEntryLines,
  paymentAccountFor,
  purchaseEntryLines,
  refundAccountFor,
  saleEntryLines,
  salePaymentLegs,
  saleReturnEntryLines,
  supplierPaymentEntryLines,
  wasteEntryLines,
};
