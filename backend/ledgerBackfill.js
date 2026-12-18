"use strict";

/*
 * Replaying the shop's history into the ledger.
 *
 * Phases 2b to 5 built the engine, wired every live write path to it, and read the statements back
 * out -- with `accounting_settings.posting_enabled` off the whole way, so not one figure on one
 * screen moved. What is left is everything that happened BEFORE the switch is turned on. Without
 * this file the ledger could only ever state the days after the switch, and "Ledger vs Reports",
 * which is the screen the owner checks the ledger with, would report every historical figure as a
 * difference.
 *
 * ## What a replay is, and what it is not
 *
 * A replay reads each document the shop already has and posts the journal entry the live path
 * would have posted for it, through the same `ledgerPostingMap.js` builders. It is therefore not
 * an interpretation of history: the accounts and the amounts come from the one posting map, so a
 * replayed bill and a bill billed tomorrow are posted by the same code.
 *
 * It posts each document **as that document stands now**, as one CREATE entry. It does not
 * reconstruct the edit history -- a bill edited twice does not get its two superseded entries and
 * their reversals. That is deliberate and it is the only honest choice: the operational tables
 * keep the current state of a document, every existing report reads that current state, and the
 * audit trail that records the edits does not carry enough to rebuild the money legs of a version
 * that no longer exists. A ledger built this way agrees with today's reports, which is exactly
 * what the owner is about to check it against.
 *
 * ## What it refuses to invent
 *
 * `documentsNeedingOwnerDecision` names what a replay cannot recover, rather than guessing:
 * shop-to-shop transfers (each receipt's own delta is not stored -- `inventory_transfer_items`
 * accumulates running totals, so N partial receipts cannot be split back apart) and lot status
 * changes whose date was never persisted. A run reports them with a count and posts nothing for
 * them. For a one-shop company both counts are zero, which is the case worth saying out loud
 * before anybody reads a reassuring total.
 *
 * ## The switch
 *
 * A replay deliberately does NOT go through `ledgerDocumentPosting.js`. That module's whole job is
 * to read the switch and refuse to post while it is off, which is correct for a document being
 * written and wrong for history being replayed: a replay is what you do BEFORE the switch goes on.
 * So the switch is read in exactly one place still, and this file is not it. What this file does
 * instead is stamp every entry it writes with `backfill_batch_id`, so a run that turns out to be
 * wrong can be removed -- the only deletion of a posted journal row this track permits -- without
 * touching a single entry the shop posted itself.
 */

const { postJournalEntry } = require("./ledgerPosting");
const {
  capitalEntryLines,
  contraEntryLines,
  customerReceiptEntryLines,
  expenseEntryLines,
  openingBalanceLines,
  openingStockLines,
  purchaseEntryLines,
  saleEntryLines,
  saleReturnEntryLines,
  supplierPaymentEntryLines,
  wasteEntryLines,
} = require("./ledgerPostingMap");

/*
 * The ledger posts a plain YYYY-MM-DD, and every SELECT above casts its date column to text with
 * `::text` so that is exactly what arrives here.
 *
 * The cast is not decoration. `pg` hands a DATE column back as a JS Date built at LOCAL midnight,
 * and reading UTC parts off that Date moves the day backwards on any machine east of Greenwich:
 * on the owner's IST laptop every document dated the 1st was replayed into the previous month, so
 * the month-by-month comparison showed two months out by the same amount in opposite directions
 * while the year and the trial balance were both right. Do not take a Date into this function.
 */
const dateKey = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) {
    // A column that escaped the cast. Read LOCAL parts, because that is the midnight `pg` built.
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return null;
};

const numberOrNull = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/*
 * One definition per document type.
 *
 * `sql` takes no parameters of its own beyond the three every definition shares -- company, from
 * and to -- so the driver below is the same loop for all of them and a new document type is a new
 * entry here, never a new branch in the loop.
 *
 * Note what every `WHERE` clause has in common: the live filter each operational report already
 * applies. A replay that counted a cancelled bill would disagree with every screen in the product,
 * and the disagreement would read as a ledger bug for ever.
 *
 * `company_id` is NOT populated by the live write path on expenses, contra entries, customer
 * payments or supplier payments -- the column exists and is left NULL. Each of those therefore
 * takes its company from `branches`, never from its own row, or the replay would post the shop's
 * money against no company and the statements would not find it.
 */
const BACKFILL_DOCUMENTS = Object.freeze([
  {
    key: "openingBalances",
    label: "Customer and supplier opening balances",
    voucherType: "OPENING_BALANCE",
    // Dated at the books' start, not at the party's creation: an opening balance has no date of
    // its own, and pretending otherwise would put the shop's starting position in the middle of a
    // month it has nothing to do with.
    sql: `
      SELECT 'CUSTOMER' AS party_kind, c.id AS party_id, c.customer_name AS party_name,
             COALESCE(c.opening_balance, 0) AS amount, c.company_id
      FROM customers c
      WHERE COALESCE(c.opening_balance, 0) <> 0
        AND ($1::INTEGER IS NULL OR c.company_id IS NULL OR c.company_id = $1)
      UNION ALL
      SELECT 'SUPPLIER' AS party_kind, s.id AS party_id, s.supplier_name AS party_name,
             COALESCE(s.opening_balance, 0) AS amount, s.company_id
      FROM suppliers s
      WHERE COALESCE(s.opening_balance, 0) <> 0
        AND ($1::INTEGER IS NULL OR s.company_id IS NULL OR s.company_id = $1)
      ORDER BY party_kind, party_id`,
    ignoresDateRange: true,
    toEntry: (row, { booksStartDate }) => ({
      sourceModule: row.party_kind === "CUSTOMER" ? "customers" : "suppliers",
      sourceRef: row.party_id,
      sourceEvent: "OPENING",
      transactionDate: booksStartDate,
      narration: `Opening balance: ${row.party_name || row.party_kind.toLowerCase()}`,
      built: openingBalanceLines({
        partyKind: row.party_kind,
        amount: row.amount,
        partyId: row.party_id,
      }),
    }),
  },
  {
    key: "openingStock",
    label: "Opening stock lots",
    voucherType: "OPENING_STOCK",
    // A lot a purchase bill owns is posted by the bill, and a lot that arrived by transfer was
    // posted by the transfer's receipt, so neither belongs here.
    sql: `
      SELECT b.id, b.product_id, b.net_payable, b.purchase_rate, b.effective_cost_per_unit,
             b.purchase_qty, b.purchase_date::text AS purchase_date, b.lot_name, b.company_id, b.branch_id,
             b.operational_location_id
      FROM inventory_batches b
      WHERE b.purchase_id IS NULL
        AND COALESCE(b.stock_source, '') <> 'TRANSFER'
        AND COALESCE(b.batch_status, 'ACTIVE') <> 'CANCELLED'
        AND ($1::INTEGER IS NULL OR b.company_id IS NULL OR b.company_id = $1)
        AND ($2::DATE IS NULL OR b.purchase_date >= $2)
        AND ($3::DATE IS NULL OR b.purchase_date <= $3)
      ORDER BY b.purchase_date, b.id`,
    toEntry: (row) => {
      // The same order `lotCostPerUnit` uses in server.js, times the quantity the lot was entered
      // with: `net_payable` is what a bill-owned lot carries and an opening lot may not have one.
      const perUnit = [row.effective_cost_per_unit, row.purchase_rate]
        .map(numberOrNull)
        .find((value) => value !== null && value > 0);
      const netPayable = numberOrNull(row.net_payable);
      const quantity = numberOrNull(row.purchase_qty) || 0;
      const costAmount = netPayable !== null && netPayable > 0
        ? netPayable
        : Math.round(((perUnit || 0) * quantity + Number.EPSILON) * 100) / 100;
      return {
        sourceModule: "inventory_batches",
        sourceRef: row.id,
        sourceEvent: "CREATE",
        transactionDate: dateKey(row.purchase_date),
        narration: `Opening stock: ${row.lot_name || `lot ${row.id}`}`,
        built: openingStockLines({ costAmount, inventoryBatchId: row.id, productId: row.product_id }),
      };
    },
  },
  {
    key: "purchases",
    label: "Purchase bills",
    voucherType: "PURCHASE",
    // Only a bill that has actually been received is a liability: an arrival with no bill behind
    // it posts nothing on the live path either (Phase 3 part 2), so it must post nothing here.
    sql: `
      SELECT p.id, p.bill_number, p.supplier_id, p.supplier_name, p.net_payable, p.paid_amount,
             p.payment_mode, p.purchase_date::text AS purchase_date, p.company_id, p.branch_id, p.operational_location_id,
             p.created_by
      FROM purchases p
      WHERE COALESCE(p.purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND COALESCE(p.purchase_bill_status, 'BILL_COMPLETED') = 'BILL_COMPLETED'
        AND ($1::INTEGER IS NULL OR p.company_id IS NULL OR p.company_id = $1)
        AND ($2::DATE IS NULL OR p.purchase_date >= $2)
        AND ($3::DATE IS NULL OR p.purchase_date <= $3)
      ORDER BY p.purchase_date, p.id`,
    toEntry: (row) => ({
      sourceModule: "purchases",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.purchase_date),
      narration: `Purchase bill ${row.bill_number || row.id}${row.supplier_name ? ` from ${row.supplier_name}` : ""}`,
      built: purchaseEntryLines({
        netPayable: row.net_payable,
        paidAmount: row.paid_amount,
        paymentMode: row.payment_mode,
        supplierId: row.supplier_id ?? null,
      }),
    }),
  },
  {
    key: "sales",
    label: "Bills",
    voucherType: "SALES",
    // `payments` is built from `sale_payments`, which carries no CREDIT row: whatever a bill was
    // not paid becomes the customer-receivable leg, which is what `salePaymentLegs` does with the
    // remainder anyway. The paise are identical either way.
    sql: `
      SELECT s.id, s.invoice_no, s.total_amount, s.other_charges_amount, s.total_cost,
             s.payment_mode, s.customer_id, s.sale_date::text AS sale_date, s.company_id, s.branch_id,
             s.operational_location_id, s.created_by,
             COALESCE(
               (SELECT json_agg(json_build_object('mode', sp.payment_mode, 'amount', sp.amount)
                                ORDER BY sp.id)
                FROM sale_payments sp
                WHERE sp.sale_id = s.id AND COALESCE(sp.status, 'POSTED') = 'POSTED'),
               '[]'::json
             ) AS payments
      FROM sales s
      WHERE COALESCE(s.sale_status, 'ACTIVE') <> 'CANCELLED'
        AND ($1::INTEGER IS NULL OR s.company_id IS NULL OR s.company_id = $1)
        AND ($2::DATE IS NULL OR s.sale_date >= $2)
        AND ($3::DATE IS NULL OR s.sale_date <= $3)
      ORDER BY s.sale_date, s.id`,
    toEntry: (row) => ({
      sourceModule: "sales",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.sale_date),
      narration: `Invoice ${row.invoice_no || row.id}`,
      built: saleEntryLines({
        totalAmount: row.total_amount,
        otherChargesAmount: row.other_charges_amount,
        totalCost: row.total_cost,
        payments: Array.isArray(row.payments) ? row.payments : [],
        paymentMode: row.payment_mode,
        customerId: row.customer_id ?? null,
      }),
    }),
  },
  {
    key: "saleReturns",
    label: "Sale returns",
    voucherType: "SALE_RETURN",
    // The customer and the shop both come from the parent bill, not from the return: a return is
    // deliberately filed under the bill's shop, and `sale_returns` keeps only the customer's name.
    sql: `
      SELECT r.id, r.return_no, r.return_date::text AS return_date, r.refund_type, r.total_return_amount,
             r.total_cost_amount, r.created_by,
             s.customer_id, s.invoice_no, s.company_id, s.branch_id, s.operational_location_id
      FROM sale_returns r
      JOIN sales s ON s.id = r.sale_id
      WHERE COALESCE(r.return_status, 'ACTIVE') <> 'CANCELLED'
        AND COALESCE(s.sale_status, 'ACTIVE') <> 'CANCELLED'
        AND ($1::INTEGER IS NULL OR s.company_id IS NULL OR s.company_id = $1)
        AND ($2::DATE IS NULL OR r.return_date >= $2)
        AND ($3::DATE IS NULL OR r.return_date <= $3)
      ORDER BY r.return_date, r.id`,
    toEntry: (row) => ({
      sourceModule: "sale_returns",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.return_date),
      narration: `Sale return ${row.return_no || row.id} on invoice ${row.invoice_no || ""}`.trim(),
      built: saleReturnEntryLines({
        totalReturnAmount: row.total_return_amount,
        totalCostAmount: row.total_cost_amount,
        refundType: row.refund_type,
        customerId: row.customer_id ?? null,
      }),
    }),
  },
  {
    key: "customerReceipts",
    label: "Money received from customers",
    voucherType: "RECEIPT",
    sql: `
      SELECT cp.id, cp.customer_id, cp.payment_date::text AS payment_date, cp.payment_amount, cp.payment_mode,
             cp.branch_id, cp.created_by, b.company_id
      FROM customer_payments cp
      LEFT JOIN branches b ON b.id = cp.branch_id
      WHERE ($1::INTEGER IS NULL OR b.company_id IS NULL OR b.company_id = $1)
        AND ($2::DATE IS NULL OR cp.payment_date >= $2)
        AND ($3::DATE IS NULL OR cp.payment_date <= $3)
      ORDER BY cp.payment_date, cp.id`,
    toEntry: (row) => ({
      sourceModule: "customer_payments",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.payment_date),
      narration: "Received from customer",
      built: customerReceiptEntryLines({
        amount: row.payment_amount,
        paymentMode: row.payment_mode,
        customerId: row.customer_id ?? null,
      }),
    }),
  },
  {
    key: "supplierPayments",
    label: "Money paid to suppliers",
    voucherType: "SUPPLIER_PAYMENT",
    sql: `
      SELECT sp.id, sp.supplier_id, sp.payment_date::text AS payment_date, sp.payment_amount, sp.rebate_amount,
             sp.payment_mode, sp.purchase_id, sp.branch_id, sp.created_by,
             p.bill_number, COALESCE(p.company_id, b.company_id) AS company_id
      FROM supplier_payments sp
      LEFT JOIN purchases p ON p.id = sp.purchase_id
      LEFT JOIN branches b ON b.id = sp.branch_id
      WHERE ($1::INTEGER IS NULL
             OR COALESCE(p.company_id, b.company_id) IS NULL
             OR COALESCE(p.company_id, b.company_id) = $1)
        AND ($2::DATE IS NULL OR sp.payment_date >= $2)
        AND ($3::DATE IS NULL OR sp.payment_date <= $3)
      ORDER BY sp.payment_date, sp.id`,
    toEntry: (row) => ({
      sourceModule: "supplier_payments",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.payment_date),
      narration: row.bill_number ? `Paid on bill ${row.bill_number}` : "Paid to supplier",
      built: supplierPaymentEntryLines({
        amount: row.payment_amount,
        rebateAmount: row.rebate_amount,
        paymentMode: row.payment_mode,
        supplierId: row.supplier_id ?? null,
      }),
    }),
  },
  {
    key: "expenses",
    label: "Expenses",
    voucherType: "EXPENSE",
    // Packing-material purchases are expensed through this same table and this same id, so they
    // are already here. Replaying `packing_purchases` as well would post the same money twice.
    sql: `
      SELECT e.id, e.expense_date::text AS expense_date, e.category, e.amount, e.payment_mode, e.paid_to,
             e.branch_id, e.created_by, b.company_id
      FROM expenses e
      LEFT JOIN branches b ON b.id = e.branch_id
      WHERE COALESCE(e.status, 'ACTIVE') = 'ACTIVE'
        AND e.active IS DISTINCT FROM FALSE
        AND ($1::INTEGER IS NULL OR b.company_id IS NULL OR b.company_id = $1)
        AND ($2::DATE IS NULL OR e.expense_date >= $2)
        AND ($3::DATE IS NULL OR e.expense_date <= $3)
      ORDER BY e.expense_date, e.id`,
    toEntry: (row) => ({
      sourceModule: "expenses",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.expense_date),
      narration: `${row.category || "Expense"}${row.paid_to ? ` - ${row.paid_to}` : ""}`,
      built: expenseEntryLines({
        amount: row.amount,
        category: row.category,
        paymentMode: row.payment_mode,
      }),
    }),
  },
  {
    key: "contraEntries",
    label: "Cash and bank transfers",
    voucherType: "CONTRA",
    sql: `
      SELECT ce.id, ce.contra_date::text AS contra_date, ce.contra_type, ce.amount, ce.branch_id, ce.created_by,
             b.company_id
      FROM contra_entries ce
      LEFT JOIN branches b ON b.id = ce.branch_id
      WHERE ce.cancelled IS DISTINCT FROM TRUE
        AND ($1::INTEGER IS NULL OR b.company_id IS NULL OR b.company_id = $1)
        AND ($2::DATE IS NULL OR ce.contra_date >= $2)
        AND ($3::DATE IS NULL OR ce.contra_date <= $3)
      ORDER BY ce.contra_date, ce.id`,
    toEntry: (row) => ({
      sourceModule: "contra_entries",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.contra_date),
      narration: "Cash and bank transfer",
      built: contraEntryLines({ contraType: row.contra_type, amount: row.amount }),
    }),
  },
  {
    key: "capitalEntries",
    label: "Capital, drawings, loans and deposits",
    voucherType: "CAPITAL",
    sql: `
      SELECT ce.id, ce.entry_date::text AS entry_date, ce.entry_type, ce.amount, ce.interest_amount, ce.payment_mode,
             ce.party_name, ce.company_id, ce.branch_id, ce.operational_location_id, ce.created_by
      FROM capital_entries ce
      WHERE COALESCE(ce.entry_status, 'ACTIVE') <> 'CANCELLED'
        AND ($1::INTEGER IS NULL OR ce.company_id IS NULL OR ce.company_id = $1)
        AND ($2::DATE IS NULL OR ce.entry_date >= $2)
        AND ($3::DATE IS NULL OR ce.entry_date <= $3)
      ORDER BY ce.entry_date, ce.id`,
    toEntry: (row) => ({
      sourceModule: "capital_entries",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.entry_date),
      narration: `${row.entry_type}${row.party_name ? ` - ${row.party_name}` : ""}`,
      built: capitalEntryLines({
        entryType: row.entry_type,
        amount: row.amount,
        interestAmount: row.interest_amount,
        paymentMode: row.payment_mode,
      }),
    }),
  },
  {
    key: "waste",
    label: "Waste",
    voucherType: "WASTE",
    sql: `
      SELECT w.id, w.cost_amount, w.waste_date::text AS waste_date, w.waste_type, w.created_by, w.company_id,
             w.branch_id, w.operational_location_id
      FROM waste_entries w
      WHERE COALESCE(w.waste_status, 'ACTIVE') <> 'CANCELLED'
        AND ($1::INTEGER IS NULL OR w.company_id IS NULL OR w.company_id = $1)
        AND ($2::DATE IS NULL OR w.waste_date >= $2)
        AND ($3::DATE IS NULL OR w.waste_date <= $3)
      ORDER BY w.waste_date, w.id`,
    toEntry: (row) => ({
      sourceModule: "waste_entries",
      sourceRef: row.id,
      sourceEvent: "CREATE",
      transactionDate: dateKey(row.waste_date),
      narration: `Waste${row.waste_type ? ` (${row.waste_type})` : ""}`,
      built: wasteEntryLines({ costAmount: row.cost_amount }),
    }),
  },
]);

/*
 * What a replay cannot recover, counted and named rather than guessed at.
 *
 * Both of these were found by reading the live write paths, not by running out of time:
 *
 * - A shop-to-shop transfer posts one voucher per dispatch and one per receipt, and a receipt can
 *   come in parts. `inventory_transfer_items` accumulates `received_quantity` rather than keeping
 *   each receipt's own delta, and the transfer's ledger date was the wall clock at the moment of
 *   the write and was never persisted. Two partial receipts therefore cannot be split back into
 *   two vouchers of the right size on the right days.
 * - A lot taken out of use, put back into use, or topped up has its date only in the audit trail's
 *   timestamp, and its cost only in the audit trail's JSON snapshot -- the live lot row may have
 *   been repriced since by a purchase edit.
 *
 * A one-shop company has no transfers at all, so for this shop both counts are expected to be
 * zero. The run says so with a number either way, because "we found none" and "we ignored some"
 * must never look the same.
 */
const UNRECOVERABLE_DOCUMENTS = Object.freeze([
  {
    key: "stockTransfers",
    label: "Shop-to-shop transfers",
    why: "Each receipt's own quantity was never stored, only the running total, and the voucher date was the clock at the time of the write.",
    sql: `
      SELECT COUNT(*)::INTEGER AS count
      FROM inventory_transfer_events e
      JOIN inventory_transfers t ON t.id = e.transfer_id
      WHERE e.event_type IN ('DISPATCH', 'RECEIVE', 'PARTIAL_RECEIVE', 'SOURCE_RECEIVE')
        AND ($1::INTEGER IS NULL OR t.company_id IS NULL OR t.company_id = $1)`,
  },
  {
    key: "lotStatusChanges",
    label: "Lot quantity added, or taken out of / put back into use",
    why: "The date was the clock at the time of the write and the lot's cost may have been changed by a purchase edit since.",
    sql: `
      SELECT COUNT(*)::INTEGER AS count
      FROM product_audit_trail
      WHERE action IN ('INVENTORY_LOT_ADD_QTY', 'INVENTORY_LOT_DEACTIVATE', 'INVENTORY_LOT_REACTIVATE')`,
  },
  {
    key: "stockAdjustments",
    label: "Physical count adjustments",
    why: "stock_adjustments stores no rate and no value, so the rupee figure can only come from the audit trail's snapshot of the lot.",
    sql: `
      SELECT COUNT(*)::INTEGER AS count
      FROM stock_adjustments
      WHERE COALESCE(adjustment_quantity, 0) <> 0
        AND ($1::INTEGER IS NULL OR company_id IS NULL OR company_id = $1)`,
  },
]);

/*
 * The three lookups the replay command needs before it can start.
 *
 * They live here, beside the document definitions, for one reason: everything in this file is run
 * against the real migrations by `ledgerBackfill.test.js`, and a query that lives in the command
 * script is a query nothing executes until somebody runs it on a shop's database. The first
 * version of this shipped with `SELECT id, name FROM companies` and `branches`, and the real
 * columns are `company_name` and `branch_name` -- so the command died on its third line, on the
 * owner's own machine, having proved nothing. Same lesson as the join in PR #118: a query is only
 * tested by being executed.
 */
const COMPANY_LOOKUP_SQL = `
  SELECT id, company_name AS name
  FROM companies
  ORDER BY id`;

const BRANCH_LOOKUP_SQL = `
  SELECT id, branch_name AS name
  FROM branches
  WHERE company_id IS NOT DISTINCT FROM $1
  ORDER BY id`;

/**
 * The shop's first document, which is where the books begin unless the owner says otherwise.
 *
 * `LEAST` over three tables rather than one: a shop that entered its opening stock before it wrote
 * a bill began earlier than its first bill, and the opening position has to be dated before
 * everything it is the opening position for.
 */
const EARLIEST_DOCUMENT_SQL = `
  SELECT LEAST(
    COALESCE((SELECT MIN(sale_date) FROM sales), CURRENT_DATE),
    COALESCE((SELECT MIN(purchase_date) FROM purchases), CURRENT_DATE),
    COALESCE((SELECT MIN(purchase_date) FROM inventory_batches), CURRENT_DATE)
  )::text AS first_document`;

/** Opens a batch. Every entry a run posts carries its id, so the run can be undone as a unit. */
const startBackfillBatch = async (client, { companyId = null, fromDate = null, toDate = null, startedBy = null, notes = null } = {}) => {
  const result = await client.query(
    `INSERT INTO ledger_backfill_batches (company_id, status, from_date, to_date, started_by, notes)
     VALUES ($1, 'RUNNING', $2, $3, $4, $5)
     RETURNING *`,
    [companyId, fromDate, toDate, startedBy, notes]
  );
  return result.rows[0];
};

const finishBackfillBatch = async (client, { batchId, status, documentCounts = null, unexplained = null } = {}) => {
  const result = await client.query(
    `UPDATE ledger_backfill_batches
     SET status = $2,
         document_counts = $3::jsonb,
         unexplained = $4::jsonb,
         finished_at = CURRENT_TIMESTAMP
     WHERE id = $1
     RETURNING *`,
    [
      batchId,
      status,
      documentCounts === null ? null : JSON.stringify(documentCounts),
      unexplained === null ? null : JSON.stringify(unexplained),
    ]
  );
  return result.rows[0];
};

/**
 * Replay one document type.
 *
 * `replayed` counts documents that had already posted: on a second run of the same range every
 * document answers that way, which is what makes a replay safe to run twice. `nothingToPost`
 * counts documents with no money in them -- a zero bill, a return of nothing -- which is not an
 * error and never was.
 */
const replayDocumentType = async (client, definition, { companyId = null, fromDate = null, toDate = null, batchId = null, booksStartDate = null, createdBy = null } = {}) => {
  const params = definition.ignoresDateRange
    ? [companyId]
    : [companyId, fromDate, toDate];
  const rows = await client.query(definition.sql, params);
  const summary = { key: definition.key, label: definition.label, read: rows.rows.length, posted: 0, replayed: 0, nothingToPost: 0, failed: 0, errors: [] };

  for (const row of rows.rows) {
    const entry = definition.toEntry(row, { booksStartDate });
    if (entry.built?.error) {
      summary.failed += 1;
      summary.errors.push({ sourceRef: entry.sourceRef, error: entry.built.error });
      continue;
    }
    if (!entry.built?.lines || entry.built.lines.length === 0) {
      summary.nothingToPost += 1;
      continue;
    }
    if (!entry.transactionDate) {
      summary.failed += 1;
      summary.errors.push({ sourceRef: entry.sourceRef, error: "This document has no date the ledger can post against." });
      continue;
    }
    const posted = await postJournalEntry(client, {
      companyId: row.company_id ?? companyId ?? null,
      branchId: row.branch_id ?? null,
      operationalLocationId: row.operational_location_id ?? null,
      voucherType: definition.voucherType,
      transactionDate: entry.transactionDate,
      sourceModule: entry.sourceModule,
      sourceRef: entry.sourceRef,
      sourceEvent: entry.sourceEvent,
      narration: entry.narration,
      createdBy: row.created_by ?? createdBy ?? null,
      lines: entry.built.lines,
      backfillBatchId: batchId,
    });
    if (posted.error) {
      summary.failed += 1;
      summary.errors.push({ sourceRef: entry.sourceRef, error: posted.error, code: posted.code });
      continue;
    }
    if (posted.replayed) summary.replayed += 1;
    else summary.posted += 1;
  }
  return summary;
};

/** Counts, per type, what a replay refuses to post, so a run never reports a reassuring silence. */
const countUnrecoverable = async (client, { companyId = null } = {}) => {
  const out = [];
  for (const item of UNRECOVERABLE_DOCUMENTS) {
    let count = 0;
    let unreadable = null;
    try {
      const result = await client.query(item.sql, item.sql.includes("$1") ? [companyId] : []);
      count = Number(result.rows[0]?.count || 0);
    } catch (error) {
      // A shop whose database predates one of these tables is not a failed run: it has none of
      // that document, and saying "could not be counted" is more honest than saying zero.
      unreadable = error.message;
    }
    out.push({ key: item.key, label: item.label, why: item.why, count, unreadable });
  }
  return out;
};

/**
 * Replay every document type, in order, inside the caller's transaction.
 *
 * The caller owns the transaction so that a dry run is a real run that is rolled back: the script
 * posts everything, reads the statements back, prints the reconciliation and then throws it all
 * away unless it was told to commit. A dry run that only pretended to post would not be able to
 * tell anybody whether the books balance.
 */
const replayLedger = async (client, { companyId = null, fromDate = null, toDate = null, batchId = null, booksStartDate = null, createdBy = null, only = null } = {}) => {
  const wanted = only && only.length > 0
    ? BACKFILL_DOCUMENTS.filter((definition) => only.includes(definition.key))
    : BACKFILL_DOCUMENTS;
  const documents = [];
  for (const definition of wanted) {
    documents.push(
      await replayDocumentType(client, definition, { companyId, fromDate, toDate, batchId, booksStartDate, createdBy })
    );
  }
  const unrecoverable = await countUnrecoverable(client, { companyId });
  const totals = documents.reduce(
    (acc, row) => ({
      read: acc.read + row.read,
      posted: acc.posted + row.posted,
      replayed: acc.replayed + row.replayed,
      nothingToPost: acc.nothingToPost + row.nothingToPost,
      failed: acc.failed + row.failed,
    }),
    { read: 0, posted: 0, replayed: 0, nothingToPost: 0, failed: 0 }
  );
  return { documents, unrecoverable, totals };
};

/**
 * Throw a replay away.
 *
 * The only deletion of a posted journal row anything in this track performs, and it is narrow on
 * purpose: rows the named batch created, nothing else, and only while they are nobody's statement
 * yet. The batch row itself stays, marked REMOVED, so the shop can still see that a replay was run
 * and discarded. An entry the shop posted itself carries no batch id and can never be reached
 * from here.
 */
const removeBackfillBatch = async (client, { batchId } = {}) => {
  if (!batchId) return { error: "Which replay is to be removed?" };
  const batch = await client.query("SELECT * FROM ledger_backfill_batches WHERE id = $1", [batchId]);
  if (!batch.rows[0]) return { error: `There is no replay numbered ${batchId}.` };

  // A replayed entry that has since been reversed, or that something else now points at, is no
  // longer only the replay's to delete: refuse the whole removal rather than leave half a batch.
  const referenced = await client.query(
    `SELECT COUNT(*)::INTEGER AS count
     FROM journal_entries je
     WHERE je.backfill_batch_id = $1
       AND (je.status <> 'POSTED' OR je.reversed_by_entry_id IS NOT NULL
            OR EXISTS (SELECT 1 FROM journal_entries other
                       WHERE other.reversal_of_entry_id = je.id))`,
    [batchId]
  );
  if (Number(referenced.rows[0]?.count || 0) > 0) {
    return {
      error: `${referenced.rows[0].count} of this replay's entries have already been corrected by a reversal, so the replay is no longer only its own to remove. Reverse what is wrong instead.`,
    };
  }

  // Counted before deleting, not read off the driver's row count: PGlite does not report one for
  // a DELETE, and a removal that cannot say how much it removed is not a removal anybody should
  // trust with posted journal rows.
  const counted = await client.query(
    `SELECT
       (SELECT COUNT(*)::INTEGER FROM journal_entries WHERE backfill_batch_id = $1) AS entries,
       (SELECT COUNT(*)::INTEGER FROM journal_entry_lines
        WHERE entry_id IN (SELECT id FROM journal_entries WHERE backfill_batch_id = $1)) AS lines`,
    [batchId]
  );
  await client.query(
    `DELETE FROM journal_entry_lines
     WHERE entry_id IN (SELECT id FROM journal_entries WHERE backfill_batch_id = $1)`,
    [batchId]
  );
  await client.query("DELETE FROM journal_entries WHERE backfill_batch_id = $1", [batchId]);
  await client.query(
    "UPDATE ledger_backfill_batches SET status = 'REMOVED', finished_at = CURRENT_TIMESTAMP WHERE id = $1",
    [batchId]
  );
  return {
    removedEntries: Number(counted.rows[0]?.entries || 0),
    removedLines: Number(counted.rows[0]?.lines || 0),
  };
};

module.exports = {
  BACKFILL_DOCUMENTS,
  BRANCH_LOOKUP_SQL,
  COMPANY_LOOKUP_SQL,
  EARLIEST_DOCUMENT_SQL,
  UNRECOVERABLE_DOCUMENTS,
  countUnrecoverable,
  dateKey,
  finishBackfillBatch,
  removeBackfillBatch,
  replayDocumentType,
  replayLedger,
  startBackfillBatch,
};
