import { describeReport } from "./reportDescriptions.js";

/**
 * Reports, simpler (3 Dec 2026). The owner found reports, bills and purchase entry "itna
 * complicated" and asked for them one at a time, reports next. Report Center was three levels deep
 * (nine category cards, then a category's reports, then the report) and every report opened with
 * all of its filters laid out at once, Sales History nine of them.
 *
 * Now the home has one search box over every report (English and the shop's own words), the
 * reports used every day on top, and every report one press away under its category. Inside a
 * report the dates are chips beside the search, and the report's own filters sit behind "More
 * filters", which says how many are on and opens by itself when any is: an effective filter is
 * never hidden.
 */

/** The reports used every day, in the order they are shown. */
export const DAILY_REPORTS = Object.freeze([
  "salesHistory",
  "purchaseHistory",
  "cashBook",
  "profitLoss",
  "stockInventory",
  "receivableReport",
]);

/** Words a person may type for a report besides its title and line (Hinglish included). */
const REPORT_WORDS = Object.freeze({
  salesHistory: "sale sales bill bills invoice bikri becha",
  discountReport: "discount chhoot chhut offer",
  editedBills: "edit edited change bill approval",
  cancelledBills: "cancel cancelled bill approval",
  purchaseHistory: "purchase kharid kharida maal supplier mandi",
  pendingPurchaseBills: "pending arrival bill later aaya",
  purchaseEditCancel: "purchase edit cancel change",
  customerLedger: "customer ledger khata udhaar party",
  supplierLedger: "supplier ledger khata party mandi",
  accountStatement: "statement account khata ledger",
  paymentReport: "payment received paid jama diya liya",
  paymentModeSummary: "cash upi card bank mode",
  receivableReport: "udhaar baaki lena receivable owes outstanding customer",
  payableReport: "dena baaki payable owe outstanding supplier",
  returnHistory: "return wapas refund",
  returnValue: "return wapas value",
  returnReason: "return wapas reason kyun",
  dailyWaste: "waste kharab kachra daily",
  monthlyWaste: "waste kharab kachra monthly mahina",
  productWiseWaste: "waste kharab product",
  mostWastedProducts: "waste kharab most",
  wasteCost: "waste kharab cost nuksan loss",
  stockInventory: "stock maal inventory lot godown bacha",
  profitLoss: "profit loss munafa fayda nuksan p&l pl",
  balanceSheet: "balance sheet",
  cashBook: "cash book galla bank rokad",
  expenseReport: "expense kharcha kharche",
});

const text = (value) => String(value ?? "").trim();

/** The category a report is listed under, or null. */
export const reportCategoryOf = (categories = [], reportId = "") =>
  (Array.isArray(categories) ? categories : []).find((category) => (category?.reports || []).includes(reportId)) || null;

/**
 * Every report the search matches, in menu order, each `{ id, title, description, categoryId,
 * categoryTitle, icon }`. Every word typed must be found in the report's title, line, category or
 * its own words ("udhaar customer" finds Receivable). An empty search matches every report.
 * `titleOf(id)` is the report's title, or "" for one this screen does not have (left out).
 */
export const findReports = (categories = [], titleOf = () => "", search = "") => {
  const words = text(search).toLowerCase().split(/\s+/).filter(Boolean);
  const found = [];
  const seen = new Set();
  for (const category of Array.isArray(categories) ? categories : []) {
    for (const id of category?.reports || []) {
      const title = text(titleOf(id));
      if (!title || seen.has(id)) continue;
      const description = describeReport(id);
      const haystack = [title, description, category.title, REPORT_WORDS[id], id].map(text).join(" ").toLowerCase();
      if (!words.every((word) => haystack.includes(word))) continue;
      seen.add(id);
      found.push({ id, title, description, categoryId: category.id, categoryTitle: category.title, icon: category.icon });
    }
  }
  return found;
};

/** The date chips over a report, in order. `custom` opens the From and To boxes. */
export const REPORT_DATE_CHIPS = Object.freeze([
  Object.freeze({ value: "today", label: "Today" }),
  Object.freeze({ value: "yesterday", label: "Yesterday" }),
  Object.freeze({ value: "week", label: "This week" }),
  Object.freeze({ value: "month", label: "This month" }),
  Object.freeze({ value: "custom", label: "Pick dates" }),
]);

const LEDGER_REPORTS = new Set(["customerLedger", "supplierLedger", "accountStatement"]);

/** Whether a report has filters of its own beyond the dates and the search. */
export const reportHasMoreFilters = (reportId) =>
  LEDGER_REPORTS.has(reportId) || ["cashBook", "lotWiseStock", "salesHistory", "purchaseHistory"].includes(reportId);

/**
 * The report's own filters that are set away from how the report opens, in words, so "More
 * filters" can say how many are on and open by itself. Settings that only change the look (club
 * items, print narration) are not filters and are not counted.
 */
export const activeReportFilters = (reportId, {
  salesFilters = {},
  purchaseFilters = {},
  accountReportFilters = {},
  cashBookFilters = {},
  lotFilter = "ACTIVE",
} = {}) => {
  const on = [];
  const add = (condition, label) => { if (condition) on.push(label); };
  if (reportId === "salesHistory") {
    add(text(salesFilters.viewMode) && salesFilters.viewMode !== "INVOICE", "View");
    add(text(salesFilters.date), "Exact date");
    add(text(salesFilters.status) && salesFilters.status !== "ACTIVE", "Status");
    add(text(salesFilters.customerMode) && salesFilters.customerMode !== "ALL", "Customer");
    add(text(salesFilters.userMode) && salesFilters.userMode !== "ALL", "User");
    add(text(salesFilters.product), "Product");
    add(text(salesFilters.lot), "Lot");
    add(text(salesFilters.paymentMode), "Payment mode");
  } else if (reportId === "purchaseHistory") {
    add(text(purchaseFilters.supplier), "Supplier");
    add(text(purchaseFilters.product), "Product");
    add(text(purchaseFilters.status) && purchaseFilters.status !== "ACTIVE", "Status");
    add(text(purchaseFilters.paymentType), "Payment type");
    add(text(purchaseFilters.date), "Exact date");
  } else if (LEDGER_REPORTS.has(reportId)) {
    add(text(accountReportFilters.accountType), "Account type");
    add(text(accountReportFilters.accountName), "Account");
    add(text(accountReportFilters.voucherType), "Voucher type");
    add(text(accountReportFilters.paymentMode), "Payment mode");
  } else if (reportId === "cashBook") {
    add(text(cashBookFilters.bookAccount) && cashBookFilters.bookAccount !== "ALL", "Book account");
    add(text(cashBookFilters.paymentMode), "Payment mode");
    add(text(cashBookFilters.accountFilter), "Account");
  } else if (reportId === "lotWiseStock") {
    add(text(lotFilter) && lotFilter !== "ACTIVE", "Lot visibility");
  }
  return on;
};

/** "More filters", "More filters · 1 on", "More filters · 3 on". */
export const moreFiltersLabel = (activeCount = 0) =>
  (Number(activeCount) > 0 ? `More filters · ${Number(activeCount)} on` : "More filters");

/** The order the home lists categories in: the money first, orders and deliveries last. */
const HOME_CATEGORY_ORDER = Object.freeze(["sales", "purchase", "accounts", "financial", "inventory", "returns", "waste", "orders", "delivery"]);

/** The categories in home order; one this list does not know keeps its place after the known ones. */
export const homeCategoryOrder = (categories = []) => {
  const rank = (category) => {
    const index = HOME_CATEGORY_ORDER.indexOf(category?.id);
    return index === -1 ? HOME_CATEGORY_ORDER.length : index;
  };
  return (Array.isArray(categories) ? categories : [])
    .map((category, index) => ({ category, index }))
    .sort((left, right) => rank(left.category) - rank(right.category) || left.index - right.index)
    .map(({ category }) => category);
};

/**
 * A ledger balance in the owner's words, beside its Dr or Cr. A customer's balance is positive
 * (Dr) when they owe the shop; a supplier's is positive (Cr) when the shop owes them. Null or an
 * unreadable figure gives "", never a guess.
 */
export const ledgerBalanceWords = (party, balance) => {
  if (balance === null || balance === undefined || balance === "") return "";
  const amount = Number(balance);
  if (!Number.isFinite(amount)) return "";
  if (amount === 0) return "settled";
  if (party === "customer") return amount > 0 ? "owes you" : "advance with you";
  if (party === "supplier") return amount > 0 ? "you owe" : "advance paid";
  return "";
};
