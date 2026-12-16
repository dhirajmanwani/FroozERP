/**
 * One place that defines the shop's profit.
 *
 * Before this module the same figure was worked out in four places that did not agree: the per-bill
 * `sales.profit`, the dashboard's net-profit trend, `/reports/summary`'s day-to-day `net_profit`,
 * and the P&L / balance sheet. On any day carrying a POS other charge, a sale return or a supplier
 * rebate the dashboard and the P&L showed different money, and neither was wrong on its own terms.
 * They are one definition now, and it is this one:
 *
 *   gross profit  = net merchandise sales - cost of goods sold
 *                 = (sales.total_amount - sales.other_charges_amount - refunds)
 *                   - (sales.total_cost - cost of the stock that came back)
 *                 = SUM(sales.profit) - return margin                       <- what POS shows
 *   net profit    = gross profit + other income + supplier rebate received
 *                   - expenses - waste at cost - interest paid on a loan
 *
 * Two deliberate choices behind that shape:
 *
 * - **A crate charge is not margin on the fruit.** `sales.profit` has always excluded
 *   `other_charges_amount` while `sales.total_amount` includes it, on purpose (see buildSalePayload:
 *   folding it in would move the profit figure on every bill carrying one, in the flattering
 *   direction). So the charges leave sales revenue too and are shown as other income, below gross
 *   profit. That is what makes gross profit here equal the figure the counter already shows.
 * - **A rebate taken when paying a supplier is not a cost of what was sold.** It arrives whenever
 *   the bill is paid, against goods that may still be on the shelf, so leaving it inside cost of
 *   goods sold moved gross margin on stock that had not moved. It is income below gross profit.
 *
 * Net profit itself does not change by either choice -- the algebra is the same -- so no past figure
 * is restated. What changes is that the dashboard and the day-to-day report now carry the two terms
 * they were missing, and every screen reaches the same number.
 *
 * Covered by backend/financialTotals.test.js.
 */

/** As-at statements have no lower bound; the shared SQL is ranged, so they start here. */
const FINANCIAL_TOTALS_EARLIEST_DATE = "1900-01-01";

/**
 * The totals every financial statement is built from, for one branch and one date range.
 *
 * Parameters are always `[dateFrom, dateTo, branchId]`. One SQL string, used by the P&L, the
 * balance sheet and the reports payload alike: two hand-kept copies of these sub-selects is how
 * they drifted apart the first time.
 *
 * Sales and their cost are net of returns, each return on its own `return_date`.
 */
const financialTotalsSql = () => `
  SELECT
    COALESCE((SELECT SUM(total_amount) FROM sales
      WHERE branch_id = $3 AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'
        AND sale_date BETWEEN $1 AND $2), 0) AS gross_sales,
    -- Crate, labour and delivery charged on a bill: money kept, but not margin on the fruit.
    COALESCE((SELECT SUM(COALESCE(other_charges_amount, 0)) FROM sales
      WHERE branch_id = $3 AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'
        AND sale_date BETWEEN $1 AND $2), 0) AS other_charges_income,
    -- A cancelled return put its stock back out again and its refund was undone, so it is not a
    -- return any more. The row stays in the register, saying so.
    -- Interest paid with a loan repayment: a cost of the period, but a finance cost, not an
    -- operating expense, so it is its own line rather than being folded into expenses.
    COALESCE((SELECT SUM(interest_amount) FROM capital_entries
      WHERE branch_id = $3 AND entry_date BETWEEN $1 AND $2
        AND COALESCE(entry_status, 'ACTIVE') <> 'CANCELLED'), 0) AS loan_interest_paid,
    COALESCE((SELECT SUM(total_return_amount) FROM sale_returns
      WHERE branch_id = $3 AND return_date BETWEEN $1 AND $2
        AND COALESCE(return_status, 'ACTIVE') <> 'CANCELLED'), 0) AS sales_returns,
    COALESCE((SELECT SUM(total_cost_amount) FROM sale_returns
      WHERE branch_id = $3 AND return_date BETWEEN $1 AND $2
        AND COALESCE(return_status, 'ACTIVE') <> 'CANCELLED'), 0) AS sales_return_cost,
    -- The lot cost of what was sold: FIFO, landed, already carrying its share of mandi tax,
    -- freight, labour, other charges and the bill rebate.
    COALESCE((SELECT SUM(total_cost) FROM sales
      WHERE branch_id = $3 AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'
        AND sale_date BETWEEN $1 AND $2), 0) AS sale_cost,
    COALESCE((SELECT SUM(mandi_tax_amount) FROM purchases
      WHERE branch_id = $3 AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_date BETWEEN $1 AND $2), 0) AS mandi_tax,
    COALESCE((SELECT SUM(freight_charges) FROM purchases
      WHERE branch_id = $3 AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_date BETWEEN $1 AND $2), 0) AS freight_charges,
    COALESCE((SELECT SUM(labour_charges) FROM purchases
      WHERE branch_id = $3 AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_date BETWEEN $1 AND $2), 0) AS labour_charges,
    COALESCE((SELECT SUM(other_charges) FROM purchases
      WHERE branch_id = $3 AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_date BETWEEN $1 AND $2), 0) AS other_purchase_charges,
    COALESCE((SELECT SUM(rebate_amount) FROM purchases
      WHERE branch_id = $3 AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_date BETWEEN $1 AND $2), 0) AS purchase_bill_rebate,
    COALESCE((SELECT SUM(rebate_amount) FROM supplier_payments
      WHERE branch_id = $3 AND cancelled = FALSE
        AND payment_date BETWEEN $1 AND $2), 0) AS supplier_rebate_received,
    COALESCE((SELECT SUM(amount) FROM expenses
      WHERE branch_id = $3 AND active IS DISTINCT FROM FALSE
        AND COALESCE(status, 'ACTIVE') <> 'CANCELLED'
        AND expense_date BETWEEN $1 AND $2), 0) AS expenses,
    COALESCE((SELECT SUM(cost_amount) FROM waste_entries
      WHERE branch_id = $3 AND COALESCE(waste_status, 'ACTIVE') <> 'CANCELLED'
        AND waste_date BETWEEN $1 AND $2), 0) AS waste_cost
`;

/** The one net-profit formula. Every caller reaches it through here. */
const netProfitFromParts = ({ grossProfit = 0, otherIncome = 0, supplierRebateReceived = 0, expenses = 0, wasteLoss = 0, loanInterestPaid = 0 } = {}) =>
  Number(grossProfit || 0)
  + Number(otherIncome || 0)
  + Number(supplierRebateReceived || 0)
  - Number(expenses || 0)
  - Number(wasteLoss || 0)
  - Number(loanInterestPaid || 0);

/**
 * The P&L, from a row of `financialTotalsSql()`.
 *
 * `purchaseCost` and `costOfGoodsSold` are both the lot cost of what was sold, net of returns --
 * they are equal, and the second name is kept because the report payload has always carried it.
 * The supplier rebate is NOT inside either: `supplierRebateInOtherIncome` tells the screen so, and
 * `includedInPurchaseCost` lists the purchase charges that genuinely are inside the landed cost and
 * must not be added again (UI-1).
 */
const profitAndLossFromTotals = (row = {}) => {
  const figure = (key) => Number(row[key] || 0);
  const grossSales = figure("gross_sales");
  const otherIncome = figure("other_charges_income");
  const salesReturns = figure("sales_returns");
  const salesReturnCost = figure("sales_return_cost");
  const salesRevenue = grossSales - otherIncome - salesReturns;
  const costOfGoodsSold = figure("sale_cost") - salesReturnCost;
  const grossProfit = salesRevenue - costOfGoodsSold;
  const supplierRebateReceived = figure("supplier_rebate_received");
  const expenses = figure("expenses");
  const wasteLoss = figure("waste_cost");
  const loanInterestPaid = figure("loan_interest_paid");
  return {
    grossSales,
    salesReturns,
    salesReturnCost,
    salesRevenue,
    otherIncome,
    purchaseCost: costOfGoodsSold,
    costOfGoodsSold,
    grossProfit,
    supplierRebateReceived,
    supplierRebateInOtherIncome: true,
    expenses,
    wasteLoss,
    loanInterestPaid,
    netProfit: netProfitFromParts({ grossProfit, otherIncome, supplierRebateReceived, expenses, wasteLoss, loanInterestPaid }),
    includedInPurchaseCost: {
      mandiTax: figure("mandi_tax"),
      freightCharges: figure("freight_charges"),
      labourCharges: figure("labour_charges"),
      otherPurchaseCharges: figure("other_purchase_charges"),
      purchaseBillRebate: figure("purchase_bill_rebate"),
    },
  };
};

module.exports = {
  FINANCIAL_TOTALS_EARLIEST_DATE,
  financialTotalsSql,
  netProfitFromParts,
  profitAndLossFromTotals,
};
