/**
 * One line per report, saying what it answers.
 *
 * Every card in a Report Center category used to say "Open report workspace" under its title, so
 * eight cards in a row carried the same sentence and a person choosing between "Payment Report" and
 * "Payment Mode Summary" had nothing to go on. Each line below is taken from the report's own
 * columns in App.jsx, so it describes what the report shows rather than what it might.
 *
 * `reportDescriptions.test.mjs` fails if a report listed in a category has no line here.
 */
import { DELIVERY_REPORT } from "./deliveryReports.js";
import { ORDER_REPORT } from "./orderReporting.js";

export const REPORT_DESCRIPTIONS = Object.freeze({
  [ORDER_REPORT.BY_DATE]: "Orders taken each day, with their value.",
  [ORDER_REPORT.BY_PRODUCT]: "Which fruit was ordered, and how much of it.",
  [ORDER_REPORT.BY_CUSTOMER]: "Who ordered, how often, and for how much.",
  [ORDER_REPORT.FULFILMENT]: "Which orders went out, and which are still open.",
  [DELIVERY_REPORT.DAILY]: "Deliveries each day: delivered, failed, cancelled, cost and ride time.",
  [DELIVERY_REPORT.COST_SHARE]: "What deliveries cost as a share of each day's sales.",
  [DELIVERY_REPORT.BY_AREA]: "Where deliveries go, what each area costs, and how often they fail.",
  [DELIVERY_REPORT.BY_PROVIDER]: "Rapido, Uber and own staff compared on cost, failures and time.",
  salesHistory: "Every bill, with items, discounts, payment and status.",
  discountReport: "Discounts given, by product and lot, and what they cost in profit.",
  editedBills: "Bills changed after saving: who changed them, who approved, and why.",
  cancelledBills: "Bills cancelled: who cancelled them, who approved, and why.",
  purchaseHistory: "Every purchase, with items, bill status and payments.",
  pendingPurchaseBills: "Stock that arrived with its bill to follow, and who entered it.",
  purchaseEditCancel: "Purchases changed or cancelled: who did it, and why.",
  customerLedger: "One customer's bills and payments, with the running balance. Opens the ledger screen.",
  supplierLedger: "One supplier's bills and payments, with the running balance. Opens the ledger screen.",
  accountStatement: "Any account's entries, with the running balance.",
  paymentReport: "Money received and paid, with party, mode and reference.",
  paymentModeSummary: "Totals by cash, UPI, card and bank for each day.",
  receivableReport: "What each customer still owes.",
  payableReport: "What is still owed to each supplier.",
  returnHistory: "Every sale return, with refund, value and reason.",
  returnValue: "How much came back each day, in quantity and value.",
  returnReason: "Why customers returned fruit, and what it cost.",
  wasteReport: "What was thrown away and what it cost, by day, by month or by product.",
  stockInventory: "Stock on hand by product and lot, with its value and every adjustment.",
  profitLoss: "Sales, cost of the fruit sold, expenses and the profit left.",
  balanceSheet: "What the business owns and owes on one date.",
  cashBook: "Cash and bank in and out, day by day.",
  expenseReport: "Every expense, by category, mode and status.",
  // The ledger-sourced statements. Each line says it comes from the ledger, so nobody mistakes one
  // of these for the report they have always used.
  ledgerComparison: "Each figure from the ledger beside the one your reports show, with the gap.",
  trialBalance: "Every account's debits and credits, and whether the two sides agree.",
  ledgerProfitLoss: "Profit and loss worked out from the ledger, not from the bills.",
  ledgerBalanceSheet: "What the shop owns and owes, from the ledger, with any difference shown.",
  ledgerCashFlow: "What cash and bank money moved against, from the ledger.",
  accountLedger: "One account's entries in order, with a running balance.",
  stockReconciliation: "Does the ledger's stock value match the stock on the shelf, lot by lot.",
});

/** The line for a report id, or "" when there is none (the card then shows its title alone). */
export const describeReport = (reportId) => REPORT_DESCRIPTIONS[reportId] || "";
