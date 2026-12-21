"use strict";

/*
 * One lot's whole life: when it came in, and every time something left it.
 *
 * 21 Dec 2026, Dhiraj: "kuch b product k lot ki detail dekhni ho - mtlb ki vo kab liya gaya aur kab
 * kab bika toh uski entry kaha he mil nahi rhi". The shop could see a lot's running totals
 * (`inventory_batches.purchase_qty`, `remaining_qty`, `waste_qty`) but not the rows behind them, so
 * "500 came in, 120 are left" could not be turned into "who took the other 380, and when".
 *
 * Everything here is read from the trail each module already writes, and nothing is inferred:
 *
 * - **Sales** come from `sale_batch_allocations`, which records the exact lot each sold unit was
 *   taken from. A bill is listed with the quantity it took from *this* lot, never the bill's whole
 *   quantity -- one line can be filled from two lots and showing the line's total would double it.
 * - **Returns and waste** keep their lot trail in a JSONB `lot_allocations` column
 *   (`sale_return_items`, `waste_entries`, both since migration 033). Rows saved before that column
 *   existed carry no trail; they are not guessed at, and the caller is told how many there are so
 *   the page can say so rather than quietly leave stock unaccounted for.
 * - **Adjustments** are `stock_adjustments`, which names the lot outright.
 *
 * A cancelled bill, return or waste entry is still part of the lot's story -- the stock went out
 * and came back -- so it is listed, marked cancelled, and left out of the totals. That is the one
 * rule that keeps "in - out = left" true on the page.
 */

/**
 * The lot itself: what it is, where it came from and what it has left.
 *
 * `$1` lot id, `$2` branch (NULL = every branch), `$3` company (NULL = every company). The branch
 * and company filters are the same shape as every other report here: applied only when known, so a
 * desktop that knows its company but not its location is not silently answered with nothing.
 */
const lotSql = `
  SELECT
    ib.id,
    ib.product_id,
    p.product_name,
    p.category,
    COALESCE(ib.unit, p.unit) AS unit,
    ib.lot_name,
    ib.lot_size,
    ib.batch_no,
    ib.purchase_date::text AS purchase_date,
    ib.created_at,
    ib.purchase_qty::NUMERIC AS purchase_qty,
    ib.remaining_qty::NUMERIC AS remaining_qty,
    COALESCE(ib.returned_qty, 0)::NUMERIC AS returned_qty,
    COALESCE(ib.waste_qty, 0)::NUMERIC AS waste_qty,
    COALESCE(ib.adjusted_qty, 0)::NUMERIC AS adjusted_qty,
    COALESCE(ib.transfer_in_qty, 0)::NUMERIC AS transfer_in_qty,
    COALESCE(ib.transfer_out_qty, 0)::NUMERIC AS transfer_out_qty,
    COALESCE(ib.effective_cost_per_unit, ib.purchase_rate)::NUMERIC AS cost_per_unit,
    ib.purchase_rate::NUMERIC AS purchase_rate,
    COALESCE(ib.purchase_bill_status, '') AS purchase_bill_status,
    COALESCE(ib.batch_status, 'ACTIVE') AS batch_status,
    COALESCE(ib.stock_source, '') AS stock_source,
    ib.remarks,
    ib.purchase_id,
    COALESCE(s.supplier_name, ib.supplier_name) AS supplier_name,
    pu.invoice_no AS purchase_invoice_no,
    pu.purchase_date::text AS purchase_bill_date
  FROM inventory_batches ib
  LEFT JOIN products p ON p.id = ib.product_id
  LEFT JOIN suppliers s ON s.id = ib.supplier_id
  LEFT JOIN purchases pu ON pu.id = ib.purchase_id
  WHERE ib.id = $1
    AND ($2::INTEGER IS NULL OR ib.branch_id = $2)
    AND ($3::INTEGER IS NULL OR ib.company_id = $3)
`;

/** Every bill that took stock from this lot, newest first. */
const salesSql = `
  SELECT
    sba.quantity::NUMERIC AS quantity,
    sba.cost_amount::NUMERIC AS cost_amount,
    si.selling_rate::NUMERIC AS selling_rate,
    si.net_amount::NUMERIC AS net_amount,
    s.id AS sale_id,
    s.invoice_no,
    s.sale_date::text AS sale_date,
    s.created_at,
    COALESCE(s.sale_status, 'COMPLETED') AS sale_status,
    s.customer_name,
    u.full_name AS billed_by
  FROM sale_batch_allocations sba
  JOIN sale_items si ON si.id = sba.sale_item_id
  JOIN sales s ON s.id = si.sale_id
  LEFT JOIN users u ON u.id = s.created_by
  WHERE sba.inventory_batch_id = $1
  ORDER BY s.sale_date DESC, s.id DESC
`;

/**
 * Stock put back by a sale return, taken out by waste, or moved by a hand adjustment.
 *
 * The first two read their lot out of a JSONB array, so the quantity is the array entry's, not the
 * row's. `jsonb_array_elements` on a NULL column yields nothing, which is exactly right: a row
 * saved before the trail existed contributes no movement here and is counted separately by
 * `untrailedRowsSql`.
 */
const returnsSql = `
  SELECT
    (allocation ->> 'quantity')::NUMERIC AS quantity,
    sri.selling_rate::NUMERIC AS selling_rate,
    sr.id AS sale_return_id,
    sr.return_no,
    sr.return_date::text AS return_date,
    COALESCE(sr.return_status, 'ACTIVE') AS return_status,
    sr.return_reason
  FROM sale_return_items sri
  JOIN sale_returns sr ON sr.id = sri.sale_return_id
  CROSS JOIN LATERAL jsonb_array_elements(sri.lot_allocations) AS allocation
  WHERE (allocation ->> 'inventory_batch_id')::TEXT = $1::TEXT
  ORDER BY sr.return_date DESC, sr.id DESC
`;

const wasteSql = `
  SELECT
    (allocation ->> 'quantity')::NUMERIC AS quantity,
    (allocation ->> 'cost_amount')::NUMERIC AS cost_amount,
    we.id AS waste_id,
    we.waste_date::text AS waste_date,
    we.waste_type,
    we.remarks,
    COALESCE(we.waste_status, 'ACTIVE') AS waste_status
  FROM waste_entries we
  CROSS JOIN LATERAL jsonb_array_elements(we.lot_allocations) AS allocation
  WHERE (allocation ->> 'inventory_batch_id')::TEXT = $1::TEXT
  ORDER BY we.waste_date DESC, we.id DESC
`;

const adjustmentsSql = `
  SELECT
    sa.id AS adjustment_id,
    sa.adjustment_date::text AS adjustment_date,
    sa.adjustment_type,
    sa.adjustment_quantity::NUMERIC AS quantity,
    sa.quantity_before::NUMERIC AS quantity_before,
    sa.physical_quantity::NUMERIC AS physical_quantity,
    sa.reason,
    sa.remarks,
    u.full_name AS adjusted_by
  FROM stock_adjustments sa
  LEFT JOIN users u ON u.id = sa.adjusted_by
  WHERE sa.inventory_batch_id = $1
  ORDER BY sa.adjustment_date DESC, sa.id DESC
`;

/**
 * Returns and waste entries for this lot's product that record no lot at all.
 *
 * They cannot be attributed to a lot, and attributing them anyway would be an invention. The page
 * says how many there are instead, so a lot whose arithmetic does not close has a reason on it.
 */
const untrailedRowsSql = `
  SELECT
    (SELECT COUNT(*) FROM sale_return_items sri
      WHERE sri.product_id = $1 AND sri.lot_allocations IS NULL) AS returns_without_lot,
    (SELECT COUNT(*) FROM waste_entries we
      WHERE we.product_id = $1 AND we.lot_allocations IS NULL) AS waste_without_lot
`;

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const round3 = (value) => Math.round(number(value) * 1000) / 1000;
const round2 = (value) => Math.round((number(value) + Number.EPSILON) * 100) / 100;

const isCancelled = (status) => String(status || "").trim().toUpperCase() === "CANCELLED";

/**
 * The movements, newest first, as one list the page can print straight.
 *
 * Each row carries `direction` ("IN" or "OUT"), the quantity as a positive number, and
 * `counted: false` when the row is cancelled. A caller must not add up `quantity` without reading
 * `counted` -- that is what `totals` below is for.
 */
const buildMovements = ({ lot, sales = [], returns = [], waste = [], adjustments = [] }) => {
  const movements = [];
  movements.push({
    kind: "ARRIVED",
    direction: "IN",
    date: lot.purchase_date || String(lot.created_at || "").slice(0, 10),
    quantity: round3(lot.purchase_qty),
    rate: round2(lot.cost_per_unit),
    amount: round2(number(lot.purchase_qty) * number(lot.cost_per_unit)),
    counted: true,
    reference: lot.purchase_invoice_no || null,
    party: lot.supplier_name || null,
    // A lot whose supplier bill has not arrived carries a placeholder cost, and saying so here is
    // the difference between "this fruit was free" and "nobody has priced it yet".
    note: String(lot.purchase_bill_status || "").toUpperCase() === "BILL_PENDING"
      ? "Supplier bill still pending — this cost is an estimate"
      : "",
  });
  for (const row of sales) {
    movements.push({
      kind: "SOLD",
      direction: "OUT",
      date: row.sale_date,
      quantity: round3(row.quantity),
      rate: round2(row.selling_rate),
      amount: round2(number(row.quantity) * number(row.selling_rate)),
      counted: !isCancelled(row.sale_status),
      reference: row.invoice_no || `Bill #${row.sale_id}`,
      party: row.customer_name || null,
      note: isCancelled(row.sale_status) ? "Bill cancelled — the stock came back" : "",
      by: row.billed_by || null,
    });
  }
  for (const row of returns) {
    movements.push({
      kind: "RETURNED",
      direction: "IN",
      date: row.return_date,
      quantity: round3(row.quantity),
      rate: round2(row.selling_rate),
      amount: round2(number(row.quantity) * number(row.selling_rate)),
      counted: !isCancelled(row.return_status),
      reference: row.return_no || `Return #${row.sale_return_id}`,
      party: null,
      note: isCancelled(row.return_status) ? "Return cancelled" : String(row.return_reason || ""),
    });
  }
  for (const row of waste) {
    movements.push({
      kind: "WASTE",
      direction: "OUT",
      date: row.waste_date,
      quantity: round3(row.quantity),
      rate: null,
      amount: round2(row.cost_amount),
      counted: !isCancelled(row.waste_status),
      reference: row.waste_type || "Waste",
      party: null,
      note: isCancelled(row.waste_status) ? "Waste cancelled — the stock went back" : String(row.remarks || ""),
    });
  }
  for (const row of adjustments) {
    const quantity = number(row.quantity);
    movements.push({
      kind: "ADJUSTED",
      direction: quantity < 0 ? "OUT" : "IN",
      date: row.adjustment_date,
      quantity: round3(Math.abs(quantity)),
      rate: null,
      amount: null,
      counted: true,
      reference: row.adjustment_type || "Adjustment",
      party: null,
      note: [row.reason, row.remarks].filter(Boolean).join(" — "),
      by: row.adjusted_by || null,
    });
  }
  // Newest first, and a stable order within a day so the page does not reshuffle between loads.
  const order = { ARRIVED: 0, SOLD: 1, RETURNED: 2, WASTE: 3, ADJUSTED: 4 };
  return movements.sort((left, right) => {
    const byDate = String(right.date || "").localeCompare(String(left.date || ""));
    if (byDate !== 0) return byDate;
    return (order[left.kind] ?? 9) - (order[right.kind] ?? 9);
  });
};

/**
 * What the movements add up to, and whether that agrees with the lot's own balance.
 *
 * `difference` is never rounded away and never presented as zero when it is not: a lot whose
 * movements do not explain its balance is a fact the shop needs, usually because of a row saved
 * before the lot trail existed. It is reported, with the untrailed counts beside it.
 */
const summariseMovements = (movements = [], lot = {}) => {
  let inQuantity = 0;
  let outQuantity = 0;
  let sold = 0;
  let soldValue = 0;
  for (const movement of movements) {
    if (!movement.counted) continue;
    if (movement.direction === "IN") inQuantity += number(movement.quantity);
    else outQuantity += number(movement.quantity);
    if (movement.kind === "SOLD") {
      sold += number(movement.quantity);
      soldValue += number(movement.amount);
    }
  }
  const expected = round3(inQuantity - outQuantity);
  const remaining = round3(lot.remaining_qty);
  return {
    inQuantity: round3(inQuantity),
    outQuantity: round3(outQuantity),
    soldQuantity: round3(sold),
    soldValue: round2(soldValue),
    expectedRemaining: expected,
    remaining,
    difference: round3(expected - remaining),
  };
};

/** The whole answer for one lot, from rows already fetched. Pure, so it is testable without a database. */
const buildLotHistory = ({ lot, sales = [], returns = [], waste = [], adjustments = [], untrailed = {} }) => {
  const movements = buildMovements({ lot, sales, returns, waste, adjustments });
  const totals = summariseMovements(movements, lot);
  const returnsWithoutLot = Number(untrailed.returns_without_lot || 0);
  const wasteWithoutLot = Number(untrailed.waste_without_lot || 0);
  return {
    lot: {
      id: lot.id,
      productId: lot.product_id,
      productName: lot.product_name || "Unnamed product",
      category: lot.category || null,
      unit: lot.unit || "",
      lotName: lot.lot_name || lot.batch_no || `Lot #${lot.id}`,
      lotSize: lot.lot_size || null,
      supplierName: lot.supplier_name || null,
      purchaseDate: lot.purchase_date || String(lot.created_at || "").slice(0, 10),
      purchaseInvoiceNo: lot.purchase_invoice_no || null,
      purchaseBillStatus: lot.purchase_bill_status || "",
      batchStatus: lot.batch_status || "ACTIVE",
      stockSource: lot.stock_source || "",
      costPerUnit: round2(lot.cost_per_unit),
      purchaseQty: round3(lot.purchase_qty),
      remainingQty: round3(lot.remaining_qty),
      remarks: lot.remarks || null,
    },
    movements,
    totals,
    // Said plainly rather than folded into the difference, because the shop can act on it.
    untrailed: {
      returnsWithoutLot,
      wasteWithoutLot,
      note: returnsWithoutLot + wasteWithoutLot > 0
        ? "Some returns or waste entries for this fruit were saved before FroozERP recorded which lot they touched, so they are not in this list."
        : "",
    },
  };
};

module.exports = {
  lotSql,
  salesSql,
  returnsSql,
  wasteSql,
  adjustmentsSql,
  untrailedRowsSql,
  buildMovements,
  summariseMovements,
  buildLotHistory,
};
