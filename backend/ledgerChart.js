/*
 * The chart of accounts, and the groups above it.
 *
 * This is the one definition. Migration 040 seeds the same rows, and
 * `backend/ledgerPosting.test.js` reads that SQL as text and holds it to this file, so the
 * database and the code can never drift into disagreeing about what "Cash in Hand" is.
 *
 * Code never refers to an account by id or by name. It uses `system_key`: an account a shop
 * renames (and it may rename any of them) still posts to the right place, and a shop that adds
 * its own accounts cannot collide with one the engine depends on.
 *
 * Nothing posts yet. Phase 2b builds the foundation; Phase 3 wires the document write paths to
 * it (docs/accounting-engine-plan.md).
 */

/**
 * The groups, in the order the owner's own specification listed them. `normal_side` is which
 * side increases an account in the group, which is how the posting code knows a debit to
 * Inventory is an increase and a debit to Sales is not.
 */
const LEDGER_ACCOUNT_GROUPS = [
  { code: "ASSETS", name: "Assets", normal_side: "DEBIT", statement: "BALANCE_SHEET" },
  { code: "LIABILITIES", name: "Liabilities", normal_side: "CREDIT", statement: "BALANCE_SHEET" },
  { code: "EQUITY", name: "Capital & Equity", normal_side: "CREDIT", statement: "BALANCE_SHEET" },
  { code: "INCOME", name: "Income", normal_side: "CREDIT", statement: "PROFIT_AND_LOSS" },
  { code: "DIRECT_COSTS", name: "Direct Costs", normal_side: "DEBIT", statement: "PROFIT_AND_LOSS" },
  { code: "OPERATING_EXPENSES", name: "Operating Expenses", normal_side: "DEBIT", statement: "PROFIT_AND_LOSS" },
  { code: "INVENTORY_LOSSES", name: "Inventory Losses", normal_side: "DEBIT", statement: "PROFIT_AND_LOSS" },
];

/**
 * The accounts the engine itself depends on. A shop may add its own beside these and may rename
 * any of them; it may not delete one or move it to another group once anything has posted
 * against it, which is what `system_locked` means.
 *
 * The codes follow the usual Indian numbering (1xxx assets, 2xxx liabilities, 3xxx equity,
 * 4xxx income, 5xxx direct costs, 6xxx expenses, 7xxx losses) so an accountant can read a trial
 * balance without a legend.
 */
const LEDGER_ACCOUNTS = [
  // Assets
  { code: "1100", system_key: "CASH_IN_HAND", name: "Cash in Hand", group_code: "ASSETS" },
  { code: "1110", system_key: "BANK", name: "Bank Account", group_code: "ASSETS" },
  // Money a customer has paid by UPI or card that the gateway has not settled into the bank yet.
  // Without these the day's takings look like bank money the shop does not have.
  { code: "1120", system_key: "UPI_CLEARING", name: "UPI Receivable (not yet settled)", group_code: "ASSETS" },
  { code: "1125", system_key: "CARD_CLEARING", name: "Card Receivable (not yet settled)", group_code: "ASSETS" },
  { code: "1200", system_key: "CUSTOMER_RECEIVABLE", name: "Customer Receivables", group_code: "ASSETS" },
  { code: "1300", system_key: "INVENTORY", name: "Inventory (Stock in Hand)", group_code: "ASSETS" },
  // Stock that has left one shop and not yet been taken in at the other. A transfer is not a
  // sale, so the value cannot sit in neither place for the days a van or a hand-off takes.
  { code: "1350", system_key: "STOCK_IN_TRANSIT", name: "Stock in Transit (between shops)", group_code: "ASSETS" },
  { code: "1400", system_key: "DEPOSITS_RECEIVABLE", name: "Security Deposits Paid", group_code: "ASSETS" },
  { code: "1500", system_key: "PACKING_INVENTORY", name: "Packing Material Stock", group_code: "ASSETS" },
  // The shop's own equipment: a juicer, a chiller, a scale, the fittings. Not stock and not an
  // expense -- entered as an expense it would wipe out a month's profit for a thing the shop still
  // owns, and entered nowhere it would make the balance sheet smaller than the shop.
  { code: "1600", system_key: "FIXED_ASSETS", name: "Equipment and Fittings", group_code: "ASSETS" },
  // A negative asset: what has been written off the equipment so far. It sits under the cost on
  // the balance sheet, so both the price paid and what is left of it stay readable.
  { code: "1650", system_key: "ACCUMULATED_DEPRECIATION", name: "Less: Written Off So Far", group_code: "ASSETS" },
  // GST paid on purchases, which the shop can set against what it owes on sales. Three accounts,
  // because a return reports each kind separately and a single figure cannot be split back out.
  { code: "1700", system_key: "CGST_INPUT", name: "CGST Paid on Purchases", group_code: "ASSETS" },
  { code: "1710", system_key: "SGST_INPUT", name: "SGST Paid on Purchases", group_code: "ASSETS" },
  { code: "1720", system_key: "IGST_INPUT", name: "IGST Paid on Purchases", group_code: "ASSETS" },

  // Liabilities
  { code: "2100", system_key: "SUPPLIER_PAYABLE", name: "Supplier Payables", group_code: "LIABILITIES" },
  { code: "2200", system_key: "OUTSTANDING_EXPENSES", name: "Outstanding Expenses", group_code: "LIABILITIES" },
  { code: "2300", system_key: "LOANS_PAYABLE", name: "Loans Payable", group_code: "LIABILITIES" },
  { code: "2400", system_key: "CUSTOMER_ADVANCES", name: "Customer Advances", group_code: "LIABILITIES" },
  // GST owed on sales. Nothing posts here until the owner switches GST on, which the screen will
  // not let them do until a tax professional has been recorded as having checked the rates.
  { code: "2500", system_key: "CGST_PAYABLE", name: "CGST Payable", group_code: "LIABILITIES" },
  { code: "2510", system_key: "SGST_PAYABLE", name: "SGST Payable", group_code: "LIABILITIES" },
  { code: "2520", system_key: "IGST_PAYABLE", name: "IGST Payable", group_code: "LIABILITIES" },

  // Equity. The shop started from nothing on the owner's own account -- "shuruat 0 se kri thi,
  // logo ne credit pr maal diya tha" -- so these open at zero and are not seeded with a figure.
  { code: "3100", system_key: "OWNER_CAPITAL", name: "Owner's Capital", group_code: "EQUITY" },
  { code: "3200", system_key: "OWNER_DRAWINGS", name: "Owner's Drawings", group_code: "EQUITY" },
  { code: "3300", system_key: "RETAINED_EARNINGS", name: "Retained Earnings", group_code: "EQUITY" },
  // Where a backfilled opening position lands when the books cannot say what it was made of.
  // Named for what it is, so no statement ever shows it as capital somebody put in.
  { code: "3900", system_key: "OPENING_BALANCE_SUSPENSE", name: "Opening Position (not yet explained)", group_code: "EQUITY" },

  // Income
  { code: "4100", system_key: "SALES", name: "Sales", group_code: "INCOME" },
  { code: "4150", system_key: "SALES_RETURNS", name: "Sales Returns", group_code: "INCOME" },
  // A crate or delivery charge is money kept but not margin on the fruit, which is why the P&L
  // already shows it below gross profit (backend/financialTotals.js).
  { code: "4200", system_key: "OTHER_OPERATING_INCOME", name: "Crate, Labour and Delivery Charged", group_code: "INCOME" },
  { code: "4300", system_key: "PURCHASE_REBATE_RECEIVED", name: "Supplier Rebate Received", group_code: "INCOME" },
  // What was in the drawer over and above what the books expected. Not income the shop earned, but
  // it has to go somewhere the owner can see it, and a surplus that keeps appearing is a sign.
  { code: "4400", system_key: "CASH_SURPLUS", name: "Cash Over on Counting", group_code: "INCOME" },
  // Equipment sold for more than what was left of it in the books.
  { code: "4500", system_key: "ASSET_SALE_GAIN", name: "Gain on Selling Equipment", group_code: "INCOME" },

  // Direct costs
  { code: "5100", system_key: "COST_OF_GOODS_SOLD", name: "Cost of Goods Sold", group_code: "DIRECT_COSTS" },
  { code: "5200", system_key: "PACKING_CONSUMED", name: "Packing Material Consumed", group_code: "DIRECT_COSTS" },

  // Operating expenses
  { code: "6100", system_key: "GENERAL_EXPENSES", name: "General Expenses", group_code: "OPERATING_EXPENSES" },
  { code: "6200", system_key: "SALARY_EXPENSE", name: "Salaries and Wages", group_code: "OPERATING_EXPENSES" },
  { code: "6300", system_key: "RENT_EXPENSE", name: "Rent", group_code: "OPERATING_EXPENSES" },
  { code: "6400", system_key: "FREIGHT_EXPENSE", name: "Freight and Transport", group_code: "OPERATING_EXPENSES" },
  // What a UPI or card gateway keeps out of a settlement.
  { code: "6500", system_key: "GATEWAY_CHARGES", name: "Payment Gateway Charges", group_code: "OPERATING_EXPENSES" },
  { code: "6600", system_key: "INTEREST_EXPENSE", name: "Interest Paid", group_code: "OPERATING_EXPENSES" },
  // What the drawer was short by when the counter counted it at the end of the day. A shortage is
  // an expense of the shop, not a correction to sales: the sales happened, the money is missing.
  { code: "6700", system_key: "CASH_SHORTAGE", name: "Cash Short on Counting", group_code: "OPERATING_EXPENSES" },
  // This month's share of the equipment's cost. Straight line over the life the owner gave it.
  { code: "6800", system_key: "DEPRECIATION_EXPENSE", name: "Equipment Written Off This Year", group_code: "OPERATING_EXPENSES" },
  // Equipment sold for less than what was left of it in the books.
  { code: "6900", system_key: "ASSET_SALE_LOSS", name: "Loss on Selling Equipment", group_code: "OPERATING_EXPENSES" },

  // Inventory losses. Fruit retail's real cost: what rots, what is cut away, what is given away.
  { code: "7100", system_key: "WASTAGE", name: "Wastage and Spoilage", group_code: "INVENTORY_LOSSES" },
  { code: "7200", system_key: "STOCK_ADJUSTMENT", name: "Stock Adjustment", group_code: "INVENTORY_LOSSES" },
];

const LEDGER_ACCOUNT_BY_KEY = new Map(LEDGER_ACCOUNTS.map((account) => [account.system_key, account]));

const SYSTEM_ACCOUNT_KEYS = LEDGER_ACCOUNTS.map((account) => account.system_key);

/** The group an account belongs to, for code that has only the key. */
const ledgerAccountGroup = (systemKey) => {
  const account = LEDGER_ACCOUNT_BY_KEY.get(systemKey);
  if (!account) return null;
  return LEDGER_ACCOUNT_GROUPS.find((group) => group.code === account.group_code) || null;
};

/** Which side increases this account. Debit on an asset is more stock; on sales it is less. */
const normalSideFor = (systemKey) => ledgerAccountGroup(systemKey)?.normal_side || null;

module.exports = {
  LEDGER_ACCOUNTS,
  LEDGER_ACCOUNT_BY_KEY,
  LEDGER_ACCOUNT_GROUPS,
  SYSTEM_ACCOUNT_KEYS,
  ledgerAccountGroup,
  normalSideFor,
};
