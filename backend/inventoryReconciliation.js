"use strict";

/*
 * Does the ledger's stock agree with the stock on the shelf?
 *
 * This is the check the whole inventory half of the accounting engine exists to pass, and it is
 * deliberately narrow about what it claims:
 *
 * - **It reconciles as at today, and says so.** `inventory_batches` keeps running totals and no
 *   history: `remaining_qty` is live, `batch_status` is live, and nothing records when a lot's
 *   quantity changed. So the only date a lot-side figure is true for is now. The balance sheet's
 *   `created_at <= date` filter against a live `remaining_qty` is not an as-at and is not
 *   repeated here -- repeating it in the very report that is supposed to be the check on it would
 *   be worse than not having the report.
 * - **The ledger side is a real as-at**, because every inventory posting carries the lot on its
 *   line, so a dated balance can be rebuilt from the journal whenever the switch has been on long
 *   enough for that to mean something. That is what `ledgerInventoryByLotSql` is for. It counts
 *   reversed entries too, deliberately: a correction marks the original REVERSED and posts an
 *   opposite entry, so excluding the original would subtract the same stock twice.
 * - **A difference is explained where it can be**, not hidden. Stock that arrived on a bill the
 *   supplier has not priced yet is on the shelf and deliberately not in the ledger: a purchase
 *   posts when the bill is received, never on the arrival. That difference is named rather than
 *   left to look like an error.
 */

/** The value of what is actually on the shelf, per lot, right now. */
const lotInventorySql = `
  SELECT
    ib.id AS inventory_batch_id,
    ib.product_id,
    p.product_name,
    ib.lot_name,
    ib.batch_no,
    COALESCE(ib.remaining_qty, 0)::NUMERIC AS remaining_qty,
    COALESCE(ib.effective_cost_per_unit, ib.purchase_rate, 0)::NUMERIC AS cost_per_unit,
    ROUND((COALESCE(ib.remaining_qty, 0) * COALESCE(ib.effective_cost_per_unit, ib.purchase_rate, 0))::NUMERIC, 2) AS lot_value,
    COALESCE(ib.purchase_bill_status, '') AS purchase_bill_status,
    COALESCE(ib.stock_source, '') AS stock_source
  FROM inventory_batches ib
  LEFT JOIN products p ON p.id = ib.product_id
  WHERE COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED'
    AND COALESCE(ib.remaining_qty, 0) <> 0
    AND ($1::INTEGER IS NULL OR ib.branch_id = $1)
    AND ($2::INTEGER IS NULL OR ib.company_id = $2)
  ORDER BY ib.id
`;

/**
 * What the ledger says stock is worth, per lot, as at a date.
 *
 * Debits less credits on the inventory control account. A line with no lot on it -- there should
 * be none, but a hand-written correction could have one -- is grouped under `null` rather than
 * dropped, so the two sides still add up to the same total.
 */
const ledgerInventoryByLotSql = `
  SELECT
    jel.inventory_batch_id,
    SUM(jel.debit_paise - jel.credit_paise)::BIGINT AS balance_paise
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key = 'INVENTORY'
    AND je.transaction_date <= $1::DATE
    AND ($2::INTEGER IS NULL OR je.branch_id = $2)
    AND ($3::INTEGER IS NULL OR je.company_id = $3)
  GROUP BY jel.inventory_batch_id
`;

/** Stock on the shelf that no bill has priced yet, which the ledger deliberately does not carry. */
const unbilledStockSql = `
  SELECT
    ROUND(COALESCE(SUM(COALESCE(ib.remaining_qty, 0) * COALESCE(ib.effective_cost_per_unit, ib.purchase_rate, 0)), 0)::NUMERIC, 2) AS unbilled_value
  FROM inventory_batches ib
  WHERE COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED'
    AND COALESCE(ib.purchase_bill_status, '') = 'BILL_PENDING'
    AND ($1::INTEGER IS NULL OR ib.branch_id = $1)
    AND ($2::INTEGER IS NULL OR ib.company_id = $2)
`;

const toPaise = (rupees) => Math.round((Number(rupees) + Number.EPSILON) * 100);
const toRupees = (paise) => Math.round(Number(paise)) / 100;

/**
 * Compare the two sides and say, per lot, where they disagree.
 *
 * Returns rupee figures, because every screen and report in this app is in rupees; the comparison
 * itself is done in whole paise so a rounding difference can never be mistaken for a real one.
 */
const compareInventory = ({ lots = [], ledgerByLot = [], unbilledValue = 0 } = {}) => {
  const ledgerPaise = new Map();
  for (const row of ledgerByLot) {
    const key = row.inventory_batch_id === null || row.inventory_batch_id === undefined
      ? null
      : String(row.inventory_batch_id);
    ledgerPaise.set(key, (ledgerPaise.get(key) || 0) + Number(row.balance_paise || 0));
  }

  const differences = [];
  let shelfPaise = 0;
  let ledgerTotalPaise = 0;
  const seen = new Set();

  for (const lot of lots) {
    const key = String(lot.inventory_batch_id);
    seen.add(key);
    const shelf = toPaise(lot.lot_value);
    const ledger = Number(ledgerPaise.get(key) || 0);
    shelfPaise += shelf;
    ledgerTotalPaise += ledger;
    if (shelf !== ledger) {
      differences.push({
        inventoryBatchId: lot.inventory_batch_id,
        productId: lot.product_id,
        productName: lot.product_name || null,
        lotName: lot.lot_name || lot.batch_no || null,
        remainingQty: Number(lot.remaining_qty),
        costPerUnit: Number(lot.cost_per_unit),
        shelfValue: toRupees(shelf),
        ledgerValue: toRupees(ledger),
        difference: toRupees(shelf - ledger),
        // Named, not guessed at: this is the one difference the design puts there on purpose.
        reason: String(lot.purchase_bill_status || "") === "BILL_PENDING"
          ? "Bill not received yet, so the purchase has not been priced into the ledger"
          : null,
      });
    }
  }

  // A lot the ledger carries and the shelf does not: sold out, cancelled, or an entry on a lot
  // that no longer exists. It still belongs in the total, or the two sides would not be comparable.
  for (const [key, ledger] of ledgerPaise.entries()) {
    if (key !== null && seen.has(key)) continue;
    if (ledger === 0) continue;
    ledgerTotalPaise += ledger;
    differences.push({
      inventoryBatchId: key === null ? null : Number(key),
      productId: null,
      productName: null,
      lotName: null,
      remainingQty: 0,
      costPerUnit: 0,
      shelfValue: 0,
      ledgerValue: toRupees(ledger),
      difference: toRupees(-ledger),
      reason: key === null
        ? "A ledger line with no lot on it"
        : "The ledger carries this lot but the shelf does not (sold out, cancelled, or removed)",
    });
  }

  const unbilledPaise = toPaise(unbilledValue);
  const differencePaise = shelfPaise - ledgerTotalPaise;

  return {
    shelfValue: toRupees(shelfPaise),
    ledgerValue: toRupees(ledgerTotalPaise),
    difference: toRupees(differencePaise),
    unbilledStockValue: toRupees(unbilledPaise),
    // What is left once the one difference the design intends is taken out. This is the figure
    // that should be zero, and the one worth looking at when it is not.
    unexplainedDifference: toRupees(differencePaise - unbilledPaise),
    balanced: differencePaise - unbilledPaise === 0,
    lotCount: lots.length,
    differences: differences.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)),
  };
};

module.exports = {
  compareInventory,
  ledgerInventoryByLotSql,
  lotInventorySql,
  unbilledStockSql,
};
