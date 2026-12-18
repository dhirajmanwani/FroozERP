/**
 * What the ledger-sourced statements show on screen.
 *
 * The server does the accounting (`backend/ledgerStatements.js`); this works out the rows, the
 * labels and — the part that matters most — what to show when there is nothing honest to show.
 * It is here rather than in App.jsx so it can be tested.
 *
 * Three rules it exists to keep:
 *
 * - **A figure the server did not send is not zero.** Every builder distinguishes "nothing moved"
 *   from "this did not load", and a caller can tell which from `state`.
 * - **The ledger is new, and the screen says so.** A trial balance covering three days next to a
 *   year of reports is not a discrepancy, it is a shorter history. `coverageNote` is what the
 *   owner reads before comparing anything.
 * - **A difference is shown as a difference.** Nothing here hides a gap between the ledger and the
 *   reports the shop already uses. Finding those gaps is the whole point of running both.
 */

/**
 * Which route each ledger report reads, and whether it is a range or an as-at figure.
 *
 * A balance sheet is as at one date and a P&L is over a range; sending the wrong one is how a
 * statement ends up quietly answering a different question than its title (the Report Center's
 * `today` default has done exactly that before). `asAt: true` means only the end date is sent.
 */
export const LEDGER_REPORT_ENDPOINTS = Object.freeze({
  ledgerComparison: { path: "/reports/ledger-comparison", asAt: false },
  trialBalance: { path: "/reports/trial-balance", asAt: true },
  ledgerProfitLoss: { path: "/reports/ledger-profit-and-loss", asAt: false },
  ledgerBalanceSheet: { path: "/reports/ledger-balance-sheet", asAt: true },
  ledgerCashFlow: { path: "/reports/ledger-cash-flow", asAt: false },
  accountLedger: { path: "/reports/general-ledger", asAt: false, needsAccount: true },
  stockReconciliation: { path: "/reports/inventory-reconciliation", asAt: true },
});

/**
 * The accounts a person can open a ledger for, in chart order.
 *
 * A copy of `backend/ledgerChart.js`, which is the one definition. It is copied rather than
 * fetched because the picker has to be drawn before anything has loaded, and a picker that is
 * empty until a request comes back is a picker nobody can use. `backend/ledgerStatements.test.js`
 * holds this list to the chart, so the two cannot drift apart silently.
 */
export const LEDGER_ACCOUNT_CHOICES = Object.freeze([
  { systemKey: "CASH_IN_HAND", code: "1100", name: "Cash in Hand" },
  { systemKey: "BANK", code: "1110", name: "Bank Account" },
  { systemKey: "UPI_CLEARING", code: "1120", name: "UPI Receivable (not yet settled)" },
  { systemKey: "CARD_CLEARING", code: "1125", name: "Card Receivable (not yet settled)" },
  { systemKey: "CUSTOMER_RECEIVABLE", code: "1200", name: "Customer Receivables" },
  { systemKey: "INVENTORY", code: "1300", name: "Inventory (Stock in Hand)" },
  { systemKey: "STOCK_IN_TRANSIT", code: "1350", name: "Stock in Transit (between shops)" },
  { systemKey: "DEPOSITS_RECEIVABLE", code: "1400", name: "Security Deposits Paid" },
  { systemKey: "PACKING_INVENTORY", code: "1500", name: "Packing Material Stock" },
  { systemKey: "FIXED_ASSETS", code: "1600", name: "Equipment and Fittings" },
  { systemKey: "ACCUMULATED_DEPRECIATION", code: "1650", name: "Less: Written Off So Far" },
  { systemKey: "CGST_INPUT", code: "1700", name: "CGST Paid on Purchases" },
  { systemKey: "SGST_INPUT", code: "1710", name: "SGST Paid on Purchases" },
  { systemKey: "IGST_INPUT", code: "1720", name: "IGST Paid on Purchases" },
  { systemKey: "SUPPLIER_PAYABLE", code: "2100", name: "Supplier Payables" },
  { systemKey: "OUTSTANDING_EXPENSES", code: "2200", name: "Outstanding Expenses" },
  { systemKey: "LOANS_PAYABLE", code: "2300", name: "Loans Payable" },
  { systemKey: "CUSTOMER_ADVANCES", code: "2400", name: "Customer Advances" },
  { systemKey: "CGST_PAYABLE", code: "2500", name: "CGST Payable" },
  { systemKey: "SGST_PAYABLE", code: "2510", name: "SGST Payable" },
  { systemKey: "IGST_PAYABLE", code: "2520", name: "IGST Payable" },
  { systemKey: "OWNER_CAPITAL", code: "3100", name: "Owner's Capital" },
  { systemKey: "OWNER_DRAWINGS", code: "3200", name: "Owner's Drawings" },
  { systemKey: "RETAINED_EARNINGS", code: "3300", name: "Retained Earnings" },
  { systemKey: "OPENING_BALANCE_SUSPENSE", code: "3900", name: "Opening Position (not yet explained)" },
  { systemKey: "SALES", code: "4100", name: "Sales" },
  { systemKey: "SALES_RETURNS", code: "4150", name: "Sales Returns" },
  { systemKey: "OTHER_OPERATING_INCOME", code: "4200", name: "Crate, Labour and Delivery Charged" },
  { systemKey: "PURCHASE_REBATE_RECEIVED", code: "4300", name: "Supplier Rebate Received" },
  { systemKey: "CASH_SURPLUS", code: "4400", name: "Cash Over on Counting" },
  { systemKey: "ASSET_SALE_GAIN", code: "4500", name: "Gain on Selling Equipment" },
  { systemKey: "COST_OF_GOODS_SOLD", code: "5100", name: "Cost of Goods Sold" },
  { systemKey: "PACKING_CONSUMED", code: "5200", name: "Packing Material Consumed" },
  { systemKey: "GENERAL_EXPENSES", code: "6100", name: "General Expenses" },
  { systemKey: "SALARY_EXPENSE", code: "6200", name: "Salaries and Wages" },
  { systemKey: "RENT_EXPENSE", code: "6300", name: "Rent" },
  { systemKey: "FREIGHT_EXPENSE", code: "6400", name: "Freight and Transport" },
  { systemKey: "GATEWAY_CHARGES", code: "6500", name: "Payment Gateway Charges" },
  { systemKey: "INTEREST_EXPENSE", code: "6600", name: "Interest Paid" },
  { systemKey: "CASH_SHORTAGE", code: "6700", name: "Cash Short on Counting" },
  { systemKey: "DEPRECIATION_EXPENSE", code: "6800", name: "Equipment Written Off This Year" },
  { systemKey: "ASSET_SALE_LOSS", code: "6900", name: "Loss on Selling Equipment" },
  { systemKey: "WASTAGE", code: "7100", name: "Wastage and Spoilage" },
  { systemKey: "STOCK_ADJUSTMENT", code: "7200", name: "Stock Adjustment" },
]);

/** Is this report one of the ledger-sourced ones? */
export const isLedgerReport = (reportId) => Object.prototype.hasOwnProperty.call(LEDGER_REPORT_ENDPOINTS, reportId);

const figure = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

/** A number the server actually sent: null, undefined and "" are "not sent", not 0. */
const present = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));

const asArray = (value) => (Array.isArray(value) ? value : []);

/**
 * Is this payload worth drawing, and what should be said if not?
 *
 * `error` wins over everything: a failed load must never be drawn as an empty statement, because
 * an empty statement reads as "the shop did no business", which is a different and much worse
 * claim than "this did not load".
 */
export const ledgerPayloadState = (payload, error = null) => {
  if (error) return { state: "error", message: typeof error === "string" ? error : "This could not be loaded" };
  if (!payload) return { state: "loading", message: "Loading…" };
  if (payload.postingEnabled === false) {
    return {
      state: "off",
      message: "The ledger is switched off, so there is nothing posted to show yet. The reports you already use are unaffected.",
    };
  }
  if (figure(payload.entryCount) === 0) {
    return { state: "empty", message: "The ledger is on, but nothing has been posted into it yet." };
  }
  return { state: "ready", message: null };
};

/** One line the owner reads before comparing a ledger figure with a report. */
export const coverageNote = (payload) => {
  if (!payload) return null;
  if (payload.postingEnabled === false) return payload.note || "Posting is switched off.";
  const from = payload.firstEntryDate;
  const count = figure(payload.entryCount);
  if (!from || count === 0) return payload.note || null;
  return `The ledger holds ${count} ${count === 1 ? "entry" : "entries"}, starting ${from}. A figure covering less time than a report is a shorter history, not a mistake.`;
};

/**
 * Trial balance rows, grouped, with the group's own subtotal.
 *
 * The check line comes last and is never omitted: a trial balance whose totals disagree is the one
 * thing in this whole engine that should stop a person in their tracks, because a database trigger
 * already refuses an unbalanced entry — so a difference here means something wrote to the journal
 * without going through the posting engine.
 */
export const trialBalanceRows = (payload) => {
  const accounts = asArray(payload?.accounts);
  const groups = [];
  for (const account of accounts) {
    const key = account.groupCode || "OTHER";
    let group = groups.find((candidate) => candidate.key === key);
    if (!group) {
      group = { key, name: account.groupName || key, rows: [], debit: 0, credit: 0 };
      groups.push(group);
    }
    group.rows.push(account);
    group.debit += figure(account.debit);
    group.credit += figure(account.credit);
  }
  const rows = [];
  for (const group of groups) {
    for (const account of group.rows) {
      rows.push({
        kind: "account",
        group: group.name,
        code: account.accountCode,
        label: account.accountName,
        systemKey: account.systemKey,
        debit: figure(account.debit),
        credit: figure(account.credit),
        balance: figure(account.balance),
      });
    }
    rows.push({
      kind: "subtotal",
      group: group.name,
      label: `Total ${group.name}`,
      debit: Math.round((group.debit + Number.EPSILON) * 100) / 100,
      credit: Math.round((group.credit + Number.EPSILON) * 100) / 100,
      balance: null,
    });
  }
  return rows;
};

/** The one check a trial balance is for, in words a person can act on. */
export const trialBalanceCheck = (payload) => {
  if (!payload || !present(payload.totalDebit)) return null;
  const balanced = payload.balanced === true;
  return {
    balanced,
    totalDebit: figure(payload.totalDebit),
    totalCredit: figure(payload.totalCredit),
    difference: figure(payload.difference),
    message: balanced
      ? "Debits and credits agree."
      : "Debits and credits do NOT agree. Every entry is checked by the database as it is written, so a difference here means something was written without going through the posting engine. Report this rather than working around it.",
  };
};

/** P&L rows in the order the statement reads, with each group's own lines underneath its heading. */
export const ledgerProfitAndLossRows = (payload) => {
  if (!payload) return [];
  const section = (heading, lines, total, totalLabel, { negative = false } = {}) => [
    ...asArray(lines).map((line) => ({
      kind: "line",
      section: heading,
      label: line.accountName || line.systemKey,
      amount: negative ? -figure(line.amount) : figure(line.amount),
    })),
    { kind: "total", section: heading, label: totalLabel, amount: negative ? -figure(total) : figure(total), emphasis: true },
  ];
  return [
    ...section("Income", payload.incomeLines, payload.income, "Total Income"),
    ...section("Direct Costs", payload.directCostLines, payload.directCosts, "Total Direct Costs", { negative: true }),
    { kind: "result", section: "Result", label: "Gross Profit", amount: figure(payload.grossProfit), emphasis: true },
    ...section("Expenses", payload.operatingExpenseLines, payload.operatingExpenses, "Total Expenses", { negative: true }),
    ...section("Stock Losses", payload.inventoryLossLines, payload.inventoryLosses, "Total Stock Losses", { negative: true }),
    {
      kind: "result",
      section: "Result",
      label: figure(payload.netProfit) < 0 ? "Net Loss" : "Net Profit",
      amount: figure(payload.netProfit),
      emphasis: true,
    },
  ];
};

/**
 * Balance sheet rows, assets on one side and what the shop owes and owns on the other.
 *
 * `profitToDate` is drawn as its own equity line, because nothing closes the year's income into
 * retained earnings until period closing exists. The difference line is drawn **whether or not it
 * is zero**: on the old balance sheet it could not be shown at all, since owner's capital was
 * defined as whatever made the two sides agree. Showing it is the reason this screen exists.
 */
export const ledgerBalanceSheetRows = (payload) => {
  if (!payload) return [];
  const assets = asArray(payload.assetLines).map((line) => ({ label: line.accountName || line.systemKey, amount: figure(line.amount) }));
  const claims = [
    ...asArray(payload.liabilityLines).map((line) => ({ label: line.accountName || line.systemKey, amount: figure(line.amount) })),
    ...asArray(payload.equityLines).map((line) => ({ label: line.accountName || line.systemKey, amount: figure(line.amount) })),
    {
      label: figure(payload.profitToDate) < 0 ? "Loss so far (not yet closed)" : "Profit so far (not yet closed)",
      amount: figure(payload.profitToDate),
    },
  ];
  const rows = [];
  const depth = Math.max(assets.length, claims.length);
  for (let index = 0; index < depth; index += 1) {
    rows.push({
      kind: "pair",
      claim: claims[index]?.label || "",
      claimAmount: claims[index] ? claims[index].amount : null,
      asset: assets[index]?.label || "",
      assetAmount: assets[index] ? assets[index].amount : null,
    });
  }
  rows.push({
    kind: "total",
    claim: "Total owed and owner's share",
    claimAmount: figure(payload.totalLiabilitiesAndEquity),
    asset: "Total Assets",
    assetAmount: figure(payload.totalAssets),
  });
  rows.push({
    kind: "check",
    claim: payload.balanced === true ? "Both sides agree" : "Difference (the two sides do not agree)",
    claimAmount: figure(payload.difference),
    asset: "",
    assetAmount: null,
    balanced: payload.balanced === true,
  });
  return rows;
};

/** Cash flow rows: opening, every account the money moved against, then closing. */
export const ledgerCashFlowRows = (payload) => {
  if (!payload) return [];
  const rows = [{ kind: "opening", label: "Opening cash and bank", amount: figure(payload.opening), emphasis: true }];
  for (const line of asArray(payload.lines)) {
    rows.push({
      kind: "line",
      label: line.accountName || line.systemKey,
      group: line.groupName || line.groupCode || "",
      amount: figure(line.amount),
    });
  }
  rows.push({ kind: "total", label: "Money in", amount: figure(payload.moneyIn) });
  rows.push({ kind: "total", label: "Money out", amount: -figure(payload.moneyOut) });
  rows.push({ kind: "closing", label: "Closing cash and bank", amount: figure(payload.closing), emphasis: true });
  if (payload.balanced !== true) {
    rows.push({
      kind: "check",
      label: "Opening plus movement does not reach closing",
      amount: figure(payload.difference),
      warning: true,
    });
  }
  return rows;
};

/**
 * The comparison rows: each figure from the ledger beside the one the shop already sees.
 *
 * A row that agrees is still shown. Hiding the agreeing rows would leave a screen of nothing but
 * problems, and the owner needs to see that most of it already matches before he is asked to look
 * at the parts that do not.
 */
export const ledgerComparisonRows = (payload) => {
  if (!payload) return [];
  const section = (heading, rows) =>
    asArray(rows).map((row) => ({
      section: heading,
      key: row.key,
      label: row.label,
      ledger: present(row.ledger) ? figure(row.ledger) : null,
      operational: present(row.operational) ? figure(row.operational) : null,
      difference: present(row.difference) ? figure(row.difference) : null,
      agrees: row.agrees === true,
      note: row.note || null,
    }));
  return [
    ...section("Profit & Loss", payload.profitAndLoss),
    ...section("Balance Sheet", payload.balanceSheet),
  ];
};

/** One sentence on whether the two sets of figures agree, for the top of the comparison screen. */
export const ledgerComparisonVerdict = (payload) => {
  const rows = ledgerComparisonRows(payload);
  if (rows.length === 0) return null;
  const disagreeing = rows.filter((row) => !row.agrees);
  if (disagreeing.length === 0) {
    return { agrees: true, count: 0, message: "Every figure checked matches the reports you already use." };
  }
  return {
    agrees: false,
    count: disagreeing.length,
    message: `${disagreeing.length} of ${rows.length} figures do not match yet. Each one is listed below with both numbers and the gap.`,
    rows: disagreeing,
  };
};

/** An account ledger's rows, as the screen lists them. */
export const accountLedgerRows = (payload) => {
  if (!payload) return [];
  return asArray(payload.entries).map((entry) => ({
    date: entry.transactionDate,
    voucher: entry.voucherNumber || null,
    voucherType: entry.voucherType || null,
    source: entry.sourceModule ? `${entry.sourceModule} #${entry.sourceRef}` : null,
    event: entry.sourceEvent || null,
    narration: entry.narration || null,
    debit: figure(entry.debit),
    credit: figure(entry.credit),
    balance: figure(entry.balance),
    // A reversal is visible as what it is, not quietly netted away: the shop should be able to see
    // that a bill was corrected and when.
    isReversal: String(entry.sourceEvent || "").startsWith("REVERSE:"),
  }));
};
