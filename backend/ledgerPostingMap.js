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
  // A cheque is bank money, which is how `BANK_PAYMENT_MODES` and the cash book already read it
  // (server.js). It is a valid supplier-payment and packing-purchase mode, so without this row a
  // cheque would fall through to the cash drawer and the bank would never see it.
  CHEQUE: "BANK",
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

/** One half of a set-off, offered to a door that posts movements of money. Never placed. */
const SET_OFF_HALF_REFUSAL = "Half of a set-off cannot be posted on its own: it moves no money. "
  + "The set-off is one voucher (setOffEntryLines).";

const isSetOffMode = (mode) => String(mode || "").trim().toUpperCase() === "SET_OFF";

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
  // SET_OFF is refused here on purpose, and loudly: it is one half of a set-off, which moves no
  // money at all and is a single voucher of its own (`setOffEntryLines`). Posting the half would
  // put the shop's cash drawer against a receivable nobody paid.
  if (isSetOffMode(paymentMode)) {
    return { error: SET_OFF_HALF_REFUSAL };
  }
  if (!account || account === "CUSTOMER_RECEIVABLE") {
    return { error: `This receipt was taken in a way the ledger cannot place: ${paymentMode || "(blank)"}.` };
  }
  const party = customerId ? { party_type: "CUSTOMER", party_id: customerId } : {};
  return {
    lines: [debit(account, paise), credit("CUSTOMER_RECEIVABLE", paise, party)],
  };
};

/**
 * One firm that both buys from the shop and sells to it, settling the two accounts against each
 * other. **No money moves.** The shop's receivable from them goes down and its payable to them goes
 * down by the same amount, and that is the whole voucher.
 *
 * It is recorded operationally as TWO rows -- one `customer_payments` and one `supplier_payments`,
 * both with mode SET_OFF and a shared `set_off_ref` -- but it must never be posted as two payment
 * vouchers. Each half on its own looks like money arriving or leaving, and the pair would put the
 * cash drawer on both sides of a movement that never happened. One document, one entry, keyed by
 * the `set_off_ref` the two halves share.
 *
 * Until 18 Dec 2026 nothing posted it at all: the set-off was the one money document of this shop
 * that reached the operational tables and no ledger.
 */
const setOffEntryLines = ({ amount, customerId = null, supplierId = null } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise <= 0) {
    return { error: "This set-off has no amount the ledger can post." };
  }
  const customer = customerId ? { party_type: "CUSTOMER", party_id: customerId } : {};
  const supplier = supplierId ? { party_type: "SUPPLIER", party_id: supplierId } : {};
  return {
    lines: [
      debit("SUPPLIER_PAYABLE", paise, supplier),
      credit("CUSTOMER_RECEIVABLE", paise, customer),
    ],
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

  // The dangerous one. An unknown mode falls back to the cash drawer by design, and SET_OFF is a
  // mode this table really carries -- so a set-off's supplier half would have credited CASH_IN_HAND
  // for money that never left the shop, and the drawer would have read short by that amount for
  // ever. A set-off is one voucher of its own; see `setOffEntryLines`.
  if (isSetOffMode(paymentMode)) {
    return { error: SET_OFF_HALF_REFUSAL };
  }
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
 * A shop-to-shop transfer, dispatch leg: stock leaves one shop and is not yet anybody's stock.
 *
 * A transfer is not a sale and earns nothing, so both legs are assets. Between the van leaving
 * and somebody at the other shop taking the goods in -- which can be the next day -- the value
 * sits in Stock in Transit. Without that account a dispatch would have to credit stock and debit
 * nothing, and the business would appear to have lost the goods for a day.
 *
 * The cost per unit is the one frozen on the transfer item (`original_cost_rate`), so the receipt
 * leg can use the identical figure and the two sides of one transfer cannot post different money.
 *
 * `movements` is one entry per lot moved: `{ costAmount, inventoryBatchId, productId }`.
 */
const stockTransferMovementLines = (movements, inTransitSide) => {
  const rows = Array.isArray(movements) ? movements : [];
  const lines = [];
  let total = 0;
  for (const movement of rows) {
    const paise = toPaise(movement?.costAmount);
    if (!Number.isInteger(paise) || paise < 0) {
      return { error: "This transfer has a line with no cost the ledger can post." };
    }
    if (paise === 0) continue;
    total += paise;
    const lot = movement?.inventoryBatchId ? { inventory_batch_id: movement.inventoryBatchId } : {};
    const product = movement?.productId ? { product_id: movement.productId } : {};
    lines.push(
      inTransitSide === "DEBIT"
        ? credit("INVENTORY", paise, { ...lot, ...product })
        : debit("INVENTORY", paise, { ...lot, ...product }),
    );
  }
  if (total === 0) return { lines: [] };
  // One voucher per dispatch or receipt, with a line per lot and the transit side as the single
  // balancing leg. The lot dimension is on the stock side, where it means something: transit has
  // no lot of its own until the goods land.
  lines.unshift(
    inTransitSide === "DEBIT"
      ? debit("STOCK_IN_TRANSIT", total)
      : credit("STOCK_IN_TRANSIT", total),
  );
  return { lines };
};

const stockTransferDispatchLines = ({ movements } = {}) => stockTransferMovementLines(movements, "DEBIT");

/** The receipt leg: the goods arrive and become the receiving shop's stock. */
const stockTransferReceiptLines = ({ movements } = {}) => stockTransferMovementLines(movements, "CREDIT");

/**
 * A physical count that disagrees with the books, and every other correction to a lot's quantity.
 *
 * A positive `costAmount` is stock found, a negative one is stock missing. Found stock is not
 * income -- nobody bought it -- so the other side is Stock Adjustment, which the chart puts with
 * wastage under inventory losses, where a shop can see what counting cost it over a year.
 */
const stockAdjustmentLines = ({ costAmount, inventoryBatchId = null, productId = null } = {}) => {
  const paise = toPaise(costAmount);
  if (!Number.isInteger(paise)) {
    return { error: "This stock adjustment has no value the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  const lot = inventoryBatchId ? { inventory_batch_id: inventoryBatchId } : {};
  const product = productId ? { product_id: productId } : {};
  const magnitude = Math.abs(paise);
  return paise > 0
    ? { lines: [debit("INVENTORY", magnitude, { ...lot, ...product }), credit("STOCK_ADJUSTMENT", magnitude)] }
    : { lines: [debit("STOCK_ADJUSTMENT", magnitude), credit("INVENTORY", magnitude, { ...lot, ...product })] };
};

/**
 * Stock the shop already had when the books began, and stock added to such a lot later.
 *
 * This is the one place the opening position is allowed to appear. It does not go to capital:
 * the owner's own account of it is that he started from nothing and suppliers gave goods on
 * credit, so an opening lot is stock against a position the books cannot yet explain, named for
 * exactly that (`OPENING_BALANCE_SUSPENSE`). Phase 6 resolves it against supplier payables.
 */
const openingStockLines = ({ costAmount, inventoryBatchId = null, productId = null } = {}) => {
  const paise = toPaise(costAmount);
  if (!Number.isInteger(paise) || paise < 0) {
    return { error: "This opening stock has no value the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  const lot = inventoryBatchId ? { inventory_batch_id: inventoryBatchId } : {};
  const product = productId ? { product_id: productId } : {};
  return {
    lines: [
      debit("INVENTORY", paise, { ...lot, ...product }),
      credit("OPENING_BALANCE_SUSPENSE", paise),
    ],
  };
};

/**
 * What a party was already owed, or already owing, before the ledger existed.
 *
 * A customer's or supplier's opening balance is not a document: nobody wrote a bill for it, and no
 * date in the shop's data says when it arose. It is the position the shop started from, so the
 * other side of it is `OPENING_BALANCE_SUSPENSE` -- the same account an opening stock lot credits.
 *
 * That is what makes the opening journal honest for this shop in particular. The owner started
 * from nothing and his suppliers gave him goods on credit, so there is no owner capital to post:
 * the opening position is supplier payables against opening stock, and the suspense account is
 * where the two meet. Whatever is left in it afterwards is a real figure -- the part of the
 * opening position the books cannot yet explain -- and the balance sheet shows it under that
 * name. Nothing here invents a capital figure to make it disappear.
 */
const openingBalanceLines = ({ partyKind, amount, partyId = null } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise < 0) {
    return { error: "This opening balance is not an amount the ledger can post." };
  }
  if (paise === 0) return { lines: [] };
  const kind = String(partyKind || "").toUpperCase();
  if (kind !== "CUSTOMER" && kind !== "SUPPLIER") {
    return { error: `An opening balance must belong to a customer or a supplier, not ${partyKind}.` };
  }
  const party = partyId ? { party_type: kind, party_id: partyId } : {};
  return kind === "CUSTOMER"
    ? {
        lines: [
          debit("CUSTOMER_RECEIVABLE", paise, party),
          credit("OPENING_BALANCE_SUSPENSE", paise),
        ],
      }
    : {
        lines: [
          debit("OPENING_BALANCE_SUSPENSE", paise),
          credit("SUPPLIER_PAYABLE", paise, party),
        ],
      };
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

/**
 * The end of a cash day: what was counted against what the books expected.
 *
 * Short money is an expense of the shop, not a correction to sales -- the sales happened and the
 * money is missing, and writing the sale down instead would hide both facts. Extra money is not
 * income the shop earned either, but it has to be visible somewhere, and a surplus that keeps
 * coming back is a sign worth seeing.
 *
 * A day that counted exactly right posts nothing at all: there is no entry to make, and an entry
 * of zero would only clutter the day book.
 */
const cashCountDifferenceLines = ({ expectedAmount, countedAmount } = {}) => {
  // `toPaise` reads null and "" as 0, because Number() does, so a missing figure has to be caught
  // here. "Nobody has counted yet" must never post as a count of nothing: that would book the
  // whole drawer as short.
  const missing = (value) => value === null || value === undefined || value === "";
  if (missing(expectedAmount)) return { error: "The books have no expected cash for this day." };
  if (missing(countedAmount)) return { error: "Enter the cash that was counted before closing the day." };
  const expectedPaise = toPaise(expectedAmount);
  const countedPaise = toPaise(countedAmount);
  if (!Number.isInteger(expectedPaise)) return { error: "The books have no expected cash for this day." };
  if (!Number.isInteger(countedPaise) || countedPaise < 0) {
    return { error: "Enter the cash that was counted before closing the day." };
  }

  const differencePaise = countedPaise - expectedPaise;
  if (differencePaise === 0) return { lines: [] };
  return differencePaise < 0
    ? { lines: [debit("CASH_SHORTAGE", -differencePaise), credit("CASH_IN_HAND", -differencePaise)] }
    : { lines: [debit("CASH_IN_HAND", differencePaise), credit("CASH_SURPLUS", differencePaise)] };
};

/** Which "not yet settled" account a settlement empties, by the mode the shop was paid in. */
const SETTLEMENT_MODE_ACCOUNTS = Object.freeze({
  UPI: "UPI_CLEARING",
  CARD: "CARD_CLEARING",
});

const settlementAccountFor = (mode) =>
  SETTLEMENT_MODE_ACCOUNTS[String(mode || "").trim().toUpperCase()] || null;

/**
 * A gateway settlement: UPI or card money reaching the bank.
 *
 * Three legs, because a settlement is three facts: the bank has the net, the gateway kept its
 * charge, and the clearing account is emptied by the gross. Posting only the net deposit would
 * leave the charge invisible -- it would look like the shop simply sold less -- and leave the
 * clearing account carrying money that has already arrived.
 *
 * The gross is the figure that clears, so `net` is never taken from the caller: it is
 * `gross - charges`, worked out here, and a charge larger than the gross is refused rather than
 * posted as a negative deposit.
 */
const settlementEntryLines = ({ mode, grossAmount, chargesAmount = 0 } = {}) => {
  const clearingAccount = settlementAccountFor(mode);
  if (!clearingAccount) return { error: "A settlement has to say whether it is UPI or card money." };

  const grossPaise = toPaise(grossAmount);
  const chargesPaise = toPaise(chargesAmount) || 0;
  if (!Number.isInteger(grossPaise) || grossPaise <= 0) {
    return { error: "A settlement needs the amount the gateway settled." };
  }
  if (!Number.isInteger(chargesPaise) || chargesPaise < 0) {
    return { error: "The gateway's charge has to be an amount, or nothing." };
  }
  if (chargesPaise > grossPaise) {
    return { error: "The gateway's charge cannot be more than the amount it settled." };
  }

  const netPaise = grossPaise - chargesPaise;
  const lines = [];
  if (netPaise > 0) lines.push(debit("BANK", netPaise));
  if (chargesPaise > 0) lines.push(debit("GATEWAY_CHARGES", chargesPaise));
  lines.push(credit(clearingAccount, grossPaise));
  return { lines };
};

/*
 * Buying a piece of equipment.
 *
 * The cost goes to FIXED_ASSETS, not to an expense: the shop still owns the thing. Which account
 * the money left is decided by the payment mode, through the same map every other payment uses, so
 * a cheque reaches the bank here exactly as it does everywhere else. An unpaid purchase sits in
 * SUPPLIER_PAYABLE, which is what CREDIT means for a supplier.
 */
const fixedAssetPurchaseLines = ({ costAmount, paymentMode } = {}) => {
  const costPaise = toPaise(costAmount);
  if (!Number.isInteger(costPaise) || costPaise <= 0) {
    return { error: "A piece of equipment needs what it cost." };
  }
  const mode = String(paymentMode || "").trim().toUpperCase();
  // CREDIT on a purchase means the supplier is owed, which is not where the customer-receivable
  // row in PAYMENT_MODE_ACCOUNTS points. Named here rather than bent there.
  const payFrom = mode === "CREDIT" || mode === "" ? "SUPPLIER_PAYABLE" : paymentAccountFor(mode);
  if (!payFrom) {
    return { error: `${paymentMode} is not a way this shop can pay for equipment.` };
  }
  return { lines: [debit("FIXED_ASSETS", costPaise), credit(payFrom, costPaise)] };
};

/*
 * One month's depreciation.
 *
 * Never against FIXED_ASSETS itself: the cost stays on the balance sheet beside what has been
 * written off it, so both the price paid and what is left of it stay readable years later. That is
 * the whole reason ACCUMULATED_DEPRECIATION exists as its own account.
 */
const depreciationLines = ({ amount } = {}) => {
  const paise = toPaise(amount);
  if (!Number.isInteger(paise) || paise <= 0) {
    return { error: "A depreciation charge needs an amount." };
  }
  return { lines: [debit("DEPRECIATION_EXPENSE", paise), credit("ACCUMULATED_DEPRECIATION", paise)] };
};

/*
 * Selling or scrapping a piece of equipment.
 *
 * Four legs, and the fourth is the point: what the shop got for it, less what was left of it in the
 * books, is a gain or a loss, and it has to be named. Posting only the money received would leave
 * the cost and its written-off half sitting on the balance sheet for a thing that has gone.
 *
 *   debit  ACCUMULATED_DEPRECIATION   everything written off this asset
 *   debit  wherever the money arrived  what it sold for (nothing when it was scrapped)
 *   credit FIXED_ASSETS               what it originally cost
 *   and whatever is left over is the gain (credit) or the loss (debit)
 */
const fixedAssetDisposalLines = ({ costAmount, accumulatedAmount, proceedsAmount = 0, paymentMode = "CASH" } = {}) => {
  const costPaise = toPaise(costAmount);
  const accumulatedPaise = toPaise(accumulatedAmount) || 0;
  const proceedsPaise = toPaise(proceedsAmount) || 0;
  if (!Number.isInteger(costPaise) || costPaise <= 0) {
    return { error: "The equipment's cost is needed before it can be taken off the books." };
  }
  if (!Number.isInteger(accumulatedPaise) || accumulatedPaise < 0 || accumulatedPaise > costPaise) {
    return { error: "What has been written off cannot be more than what the equipment cost." };
  }
  if (!Number.isInteger(proceedsPaise) || proceedsPaise < 0) {
    return { error: "What the equipment sold for has to be an amount, or nothing." };
  }
  const intoAccount = proceedsPaise > 0 ? paymentAccountFor(paymentMode) : null;
  if (proceedsPaise > 0 && !intoAccount) {
    return { error: `${paymentMode} is not a way this shop can be paid for equipment.` };
  }
  const bookValuePaise = costPaise - accumulatedPaise;
  const lines = [];
  if (accumulatedPaise > 0) lines.push(debit("ACCUMULATED_DEPRECIATION", accumulatedPaise));
  if (proceedsPaise > 0) lines.push(debit(intoAccount, proceedsPaise));
  lines.push(credit("FIXED_ASSETS", costPaise));
  const result = proceedsPaise - bookValuePaise;
  if (result > 0) lines.push(credit("ASSET_SALE_GAIN", result));
  if (result < 0) lines.push(debit("ASSET_SALE_LOSS", -result));
  return { lines, bookValuePaise, resultPaise: result };
};

module.exports = {
  CAPITAL_ENTRY_POSTINGS,
  CONTRA_DEPOSIT_TYPES,
  EXPENSE_CATEGORY_ACCOUNTS,
  PAYMENT_MODE_ACCOUNTS,
  REFUND_TYPE_ACCOUNTS,
  SET_OFF_HALF_REFUSAL,
  SETTLEMENT_MODE_ACCOUNTS,
  capitalEntryLines,
  cashCountDifferenceLines,
  contraEntryLines,
  customerReceiptEntryLines,
  depreciationLines,
  expenseAccountFor,
  expenseEntryLines,
  fixedAssetDisposalLines,
  fixedAssetPurchaseLines,
  paymentAccountFor,
  purchaseEntryLines,
  refundAccountFor,
  saleEntryLines,
  salePaymentLegs,
  openingBalanceLines,
  openingStockLines,
  saleReturnEntryLines,
  setOffEntryLines,
  settlementAccountFor,
  settlementEntryLines,
  stockAdjustmentLines,
  stockTransferDispatchLines,
  stockTransferReceiptLines,
  supplierPaymentEntryLines,
  wasteEntryLines,
};
