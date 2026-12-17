"use strict";

/*
 * The statements, read out of the ledger instead of worked out from the operational tables.
 *
 * Every figure in this file comes from `journal_entry_lines`. Nothing here SUMs a sale, a purchase
 * or an expense: that is the whole point. The existing reports stay exactly as they are and these
 * are shown beside them, so the two can be compared on real data for as long as it takes before
 * anybody is asked to trust the new ones.
 *
 * Three rules:
 *
 * - **Whole paise everywhere, rupees only at the edge.** A statement that adds rounded rupees
 *   disagrees with itself by a paisa somewhere, and then nobody can tell a real difference from a
 *   rounding one.
 * - **Every entry counts, reversed ones included.** This looks wrong and is not. A correction
 *   marks the original `REVERSED` *and* posts an opposite entry, so the two already net to
 *   nothing. Filtering on `status = 'POSTED'` as well would take the original out while leaving
 *   its reversal standing, and subtract the same money twice -- which is exactly what the first
 *   version of these queries did, until the test below caught it. `status` is a label for a
 *   person reading one entry, never a filter on a total.
 * - **The normal side decides the sign.** An asset or a cost is positive when it has been debited;
 *   income, a liability and equity are positive when credited. A trial balance that prints a
 *   negative "Sales" is a trial balance nobody reads twice.
 */

const { LEDGER_ACCOUNT_GROUPS } = require("./ledgerChart");

const GROUP_BY_CODE = new Map(LEDGER_ACCOUNT_GROUPS.map((group) => [group.code, group]));

const PROFIT_AND_LOSS_GROUPS = LEDGER_ACCOUNT_GROUPS
  .filter((group) => group.statement === "PROFIT_AND_LOSS")
  .map((group) => group.code);

const BALANCE_SHEET_GROUPS = LEDGER_ACCOUNT_GROUPS
  .filter((group) => group.statement === "BALANCE_SHEET")
  .map((group) => group.code);

/** Where money the shop can actually spend sits. */
const CASH_ACCOUNT_KEYS = Object.freeze(["CASH_IN_HAND", "BANK", "UPI_CLEARING", "CARD_CLEARING"]);

/**
 * Every account's debits and credits, as at a date (or over a range, when `$1` is given).
 *
 * `$1` is the from-date and may be null, which makes it "everything up to `$2`" -- a balance sheet
 * wants that, a P&L wants a range. Accounts with no movement are left out rather than printed as
 * rows of zero.
 */
const trialBalanceSql = `
  SELECT
    la.id AS ledger_account_id,
    la.account_code,
    la.system_key,
    la.account_name,
    la.group_code,
    SUM(jel.debit_paise)::BIGINT AS debit_paise,
    SUM(jel.credit_paise)::BIGINT AS credit_paise
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE ($1::DATE IS NULL OR je.transaction_date >= $1::DATE)
    AND je.transaction_date <= $2::DATE
    AND ($3::INTEGER IS NULL OR je.branch_id = $3)
    AND ($4::INTEGER IS NULL OR je.company_id = $4)
  GROUP BY la.id, la.account_code, la.system_key, la.account_name, la.group_code
  ORDER BY la.account_code
`;

/** One account's entries, in order, so a figure can be followed back to the documents behind it. */
const generalLedgerSql = `
  SELECT
    je.id AS entry_id,
    je.voucher_no AS voucher_number,
    je.voucher_type,
    je.transaction_date,
    je.source_module,
    je.source_ref,
    je.source_event,
    je.narration AS entry_narration,
    jel.narration AS line_narration,
    jel.debit_paise::BIGINT AS debit_paise,
    jel.credit_paise::BIGINT AS credit_paise,
    jel.party_type,
    jel.party_id,
    jel.product_id,
    jel.inventory_batch_id
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key = $1
    AND je.transaction_date >= $2::DATE
    AND je.transaction_date <= $3::DATE
    AND ($4::INTEGER IS NULL OR je.branch_id = $4)
    AND ($5::INTEGER IS NULL OR je.company_id = $5)
  ORDER BY je.transaction_date, je.id, jel.line_no
`;

/** What that account stood at the day before the range began, so the ledger opens where it left off. */
const generalLedgerOpeningSql = `
  SELECT COALESCE(SUM(jel.debit_paise - jel.credit_paise), 0)::BIGINT AS opening_paise
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key = $1
    AND je.transaction_date < $2::DATE
    AND ($3::INTEGER IS NULL OR je.branch_id = $3)
    AND ($4::INTEGER IS NULL OR je.company_id = $4)
`;

/**
 * What moved through the cash and bank accounts, and what it moved against.
 *
 * A cash flow statement from a ledger is this: every entry that touched money, grouped by the
 * other accounts in the same entry. It is honest about what it cannot see -- an entry whose other
 * side is another cash account (carrying notes to the bank) nets to nothing and is shown as its
 * own line rather than counted as a flow.
 */
const cashMovementSql = `
  WITH money AS (
    SELECT jel.entry_id, SUM(jel.debit_paise - jel.credit_paise)::BIGINT AS net_paise
    FROM journal_entry_lines jel
    JOIN journal_entries je ON je.id = jel.entry_id
    JOIN ledger_accounts la ON la.id = jel.ledger_account_id
    WHERE la.system_key = ANY($1::TEXT[])
      AND je.transaction_date >= $2::DATE
      AND je.transaction_date <= $3::DATE
      AND ($4::INTEGER IS NULL OR je.branch_id = $4)
      AND ($5::INTEGER IS NULL OR je.company_id = $5)
    GROUP BY jel.entry_id
  )
  SELECT
    la.system_key,
    la.account_name,
    la.group_code,
    SUM(jel.credit_paise - jel.debit_paise)::BIGINT AS net_paise
  FROM money
  JOIN journal_entry_lines jel ON jel.entry_id = money.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key <> ALL($1::TEXT[])
  GROUP BY la.system_key, la.account_name, la.group_code
  ORDER BY la.system_key
`;

const toRupees = (paise) => Math.round(Number(paise || 0)) / 100;

/** A row's balance, signed the way its group reads: debit-normal positive, credit-normal positive. */
const signedPaise = (row) => {
  const debit = Number(row.debit_paise || 0);
  const credit = Number(row.credit_paise || 0);
  const normalSide = GROUP_BY_CODE.get(row.group_code)?.normal_side || "DEBIT";
  return normalSide === "CREDIT" ? credit - debit : debit - credit;
};

/**
 * The trial balance: every account with movement, and the one check that matters.
 *
 * `balanced` is total debits against total credits in whole paise. It is enforced per entry by a
 * database trigger, so this should never be false -- and if it ever is, it means something wrote
 * to `journal_entry_lines` without going through the posting engine, which is worth shouting
 * about rather than quietly displaying.
 */
const buildTrialBalance = (rows = []) => {
  let debitPaise = 0;
  let creditPaise = 0;
  const accounts = rows.map((row) => {
    const debit = Number(row.debit_paise || 0);
    const credit = Number(row.credit_paise || 0);
    debitPaise += debit;
    creditPaise += credit;
    return {
      ledgerAccountId: row.ledger_account_id,
      accountCode: row.account_code,
      systemKey: row.system_key,
      accountName: row.account_name,
      groupCode: row.group_code,
      groupName: GROUP_BY_CODE.get(row.group_code)?.name || row.group_code,
      debit: toRupees(debit),
      credit: toRupees(credit),
      balance: toRupees(signedPaise(row)),
    };
  });
  return {
    accounts,
    totalDebit: toRupees(debitPaise),
    totalCredit: toRupees(creditPaise),
    difference: toRupees(debitPaise - creditPaise),
    balanced: debitPaise === creditPaise,
  };
};

const sumGroup = (rows, groupCode) =>
  rows
    .filter((row) => row.group_code === groupCode)
    .reduce((total, row) => total + signedPaise(row), 0);

const groupLines = (rows, groupCode) =>
  rows
    .filter((row) => row.group_code === groupCode && signedPaise(row) !== 0)
    .map((row) => ({
      systemKey: row.system_key,
      accountCode: row.account_code,
      accountName: row.account_name,
      amount: toRupees(signedPaise(row)),
    }))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

/**
 * A P&L from the ledger, in the same shape the existing one shows.
 *
 * Gross profit is income less direct costs; net profit takes operating expenses and inventory
 * losses off that. The group a cost sits in is the chart's, not a list repeated here, so moving an
 * account between groups moves it on this statement too and cannot be forgotten.
 */
const buildProfitAndLoss = (rows = []) => {
  const income = sumGroup(rows, "INCOME");
  const directCosts = sumGroup(rows, "DIRECT_COSTS");
  const operatingExpenses = sumGroup(rows, "OPERATING_EXPENSES");
  const inventoryLosses = sumGroup(rows, "INVENTORY_LOSSES");
  const grossProfitPaise = income - directCosts;
  const netProfitPaise = grossProfitPaise - operatingExpenses - inventoryLosses;
  return {
    income: toRupees(income),
    incomeLines: groupLines(rows, "INCOME"),
    directCosts: toRupees(directCosts),
    directCostLines: groupLines(rows, "DIRECT_COSTS"),
    grossProfit: toRupees(grossProfitPaise),
    operatingExpenses: toRupees(operatingExpenses),
    operatingExpenseLines: groupLines(rows, "OPERATING_EXPENSES"),
    inventoryLosses: toRupees(inventoryLosses),
    inventoryLossLines: groupLines(rows, "INVENTORY_LOSSES"),
    netProfit: toRupees(netProfitPaise),
    netProfitPaise,
  };
};

/**
 * A balance sheet from the ledger, as at a date.
 *
 * Equity carries the profit the books have earned up to that date, because nothing closes the
 * year's income into retained earnings yet -- period closing is Phase 7. So the statement says
 * plainly what it did: `profitToDate` is shown as its own line inside equity, and `difference` is
 * the figure that should be zero. There is no plug here. The old balance sheet could never show an
 * imbalance because owner's capital was *defined* as whatever made it balance; this one shows the
 * imbalance, which is the entire reason for building it.
 */
const buildBalanceSheet = (rows = []) => {
  const assets = sumGroup(rows, "ASSETS");
  const liabilities = sumGroup(rows, "LIABILITIES");
  const equity = sumGroup(rows, "EQUITY");
  const { netProfitPaise } = buildProfitAndLoss(rows);
  const equityWithProfit = equity + netProfitPaise;
  const differencePaise = assets - (liabilities + equityWithProfit);
  return {
    assets: toRupees(assets),
    assetLines: groupLines(rows, "ASSETS"),
    liabilities: toRupees(liabilities),
    liabilityLines: groupLines(rows, "LIABILITIES"),
    equity: toRupees(equity),
    equityLines: groupLines(rows, "EQUITY"),
    profitToDate: toRupees(netProfitPaise),
    totalEquity: toRupees(equityWithProfit),
    totalAssets: toRupees(assets),
    totalLiabilitiesAndEquity: toRupees(liabilities + equityWithProfit),
    difference: toRupees(differencePaise),
    balanced: differencePaise === 0,
  };
};

/** Money in and out over the range, by what it moved against. */
const buildCashFlow = (movementRows = [], { openingPaise = 0, closingPaise = 0 } = {}) => {
  let inPaise = 0;
  let outPaise = 0;
  const lines = movementRows
    .map((row) => {
      const net = Number(row.net_paise || 0);
      if (net > 0) inPaise += net;
      else outPaise += -net;
      return {
        systemKey: row.system_key,
        accountName: row.account_name,
        groupCode: row.group_code,
        groupName: GROUP_BY_CODE.get(row.group_code)?.name || row.group_code,
        amount: toRupees(net),
      };
    })
    .filter((line) => line.amount !== 0)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

  const movementPaise = inPaise - outPaise;
  const statedClosing = Number(closingPaise);
  const expectedClosing = Number(openingPaise) + movementPaise;
  return {
    opening: toRupees(openingPaise),
    moneyIn: toRupees(inPaise),
    moneyOut: toRupees(outPaise),
    netMovement: toRupees(movementPaise),
    closing: toRupees(statedClosing),
    // Opening plus what moved must be the closing balance. Any gap means an entry moved money
    // against another money account only, which is not a flow -- or that something is wrong.
    difference: toRupees(statedClosing - expectedClosing),
    balanced: statedClosing - expectedClosing === 0,
    lines,
  };
};

/**
 * A running balance down one account's entries.
 *
 * The running figure is in paise and converted once per row, so a long ledger cannot drift.
 */
const buildGeneralLedger = (rows = [], { openingPaise = 0, normalSide = "DEBIT" } = {}) => {
  const sign = normalSide === "CREDIT" ? -1 : 1;
  let runningPaise = Number(openingPaise || 0);
  const entries = rows.map((row) => {
    const debit = Number(row.debit_paise || 0);
    const credit = Number(row.credit_paise || 0);
    runningPaise += debit - credit;
    return {
      entryId: row.entry_id,
      voucherNumber: row.voucher_number,
      voucherType: row.voucher_type,
      transactionDate: row.transaction_date,
      sourceModule: row.source_module,
      sourceRef: row.source_ref,
      sourceEvent: row.source_event,
      narration: row.line_narration || row.entry_narration || null,
      debit: toRupees(debit),
      credit: toRupees(credit),
      balance: toRupees(runningPaise * sign),
      partyType: row.party_type || null,
      partyId: row.party_id || null,
      productId: row.product_id || null,
      inventoryBatchId: row.inventory_batch_id || null,
    };
  });
  return {
    opening: toRupees(Number(openingPaise || 0) * sign),
    closing: toRupees(runningPaise * sign),
    entryCount: entries.length,
    entries,
  };
};

/**
 * The ledger's figure beside the one the shop already sees.
 *
 * This is what Phase 5 is for. Each row names both numbers and the gap between them; nothing is
 * reconciled away and nothing is hidden. A difference is reported as a difference -- the point is
 * to find them on real data before the switch is ever turned on for good.
 */
const compareWithOperational = (pairs = []) =>
  pairs.map(({ key, label, ledger, operational, note = null }) => {
    const ledgerPaise = Math.round(Number(ledger || 0) * 100);
    const operationalPaise = Math.round(Number(operational || 0) * 100);
    return {
      key,
      label,
      ledger: toRupees(ledgerPaise),
      operational: toRupees(operationalPaise),
      difference: toRupees(ledgerPaise - operationalPaise),
      agrees: ledgerPaise === operationalPaise,
      note,
    };
  });

module.exports = {
  BALANCE_SHEET_GROUPS,
  CASH_ACCOUNT_KEYS,
  PROFIT_AND_LOSS_GROUPS,
  buildBalanceSheet,
  buildCashFlow,
  buildGeneralLedger,
  buildProfitAndLoss,
  buildTrialBalance,
  cashMovementSql,
  compareWithOperational,
  generalLedgerOpeningSql,
  generalLedgerSql,
  trialBalanceSql,
};
