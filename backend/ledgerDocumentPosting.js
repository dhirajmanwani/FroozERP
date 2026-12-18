"use strict";

/*
 * The one door between a document write path and the ledger.
 *
 * Every call site in `server.js` goes through `postDocumentEntry`, for three reasons:
 *
 * - **One switch.** `accounting_settings.posting_enabled` is read here and nowhere else. While it
 *   is off -- which is how it ships -- nothing is written and every write path behaves exactly as
 *   it did before, so the engine can be built and reviewed before it touches a single bill.
 * - **One failure rule.** When posting IS on and an entry cannot be built or written, the document
 *   fails with it. That is the whole point of posting inside the document's transaction: a bill
 *   that saved while its journal entry did not is a set of books that disagrees with the shop, and
 *   nobody would find out until a statement was read months later. An error here must never be
 *   swallowed into a silent success.
 * - **One place to read.** A reviewer can see every account a document touches by reading
 *   `ledgerPostingMap.js`, and every rule about when it touches them by reading this file.
 */

const { POSTING_CODES, postJournalEntry, reverseJournalEntry } = require("./ledgerPosting");
const {
  capitalEntryLines,
  cashCountDifferenceLines,
  contraEntryLines,
  customerReceiptEntryLines,
  expenseEntryLines,
  setOffEntryLines,
  openingStockLines,
  purchaseEntryLines,
  saleEntryLines,
  saleReturnEntryLines,
  settlementEntryLines,
  fixedAssetPurchaseLines,
  fixedAssetDisposalLines,
  depreciationLines,
  stockAdjustmentLines,
  stockTransferDispatchLines,
  stockTransferReceiptLines,
  supplierPaymentEntryLines,
  wasteEntryLines,
} = require("./ledgerPostingMap");

const POSTING_DISABLED = Object.freeze({ posted: false, skipped: true, reason: "POSTING_DISABLED" });

/** What a failed posting is called when it reaches a route's response. */
const LEDGER_POSTING_FAILED = "LEDGER_POSTING_FAILED";

/**
 * Is the ledger on for this company?
 *
 * A cloud that has not had migration 040 applied yet has no `accounting_settings` table at all,
 * and a device's local database never will. Both answer "off" rather than throwing: the switch
 * being unreachable is not the same as a document failing, and an ERP whose billing stops because
 * an accounting table is missing is worse than one whose ledger waits.
 */
const isPostingEnabled = async (client, companyId = null) => {
  // Asked of the catalogue first, never by trying the table and catching the error. A failed query
  // inside the document's transaction aborts that transaction, so every statement after it fails
  // too: the probe would not read "off", it would take the bill down with it.
  const available = await client.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'accounting_settings'
       AND column_name = 'posting_enabled'
     LIMIT 1`
  );
  if (available.rows.length === 0) return false;

  const result = await client.query(
    `SELECT posting_enabled FROM accounting_settings
     WHERE company_id IS NOT DISTINCT FROM $1`,
    [companyId ?? null]
  );
  if (result.rows.length === 0) return false;
  return result.rows[0].posting_enabled === true;
};

/**
 * Post one document's entry, inside the caller's transaction.
 *
 * `buildLines` is called only once the switch is known to be on, so a posting map that refuses a
 * document it cannot place cannot refuse a bill on a shop that is not using the ledger yet.
 */
const postDocumentEntry = async (client, {
  companyId = null,
  buildLines,
  ...entry
} = {}) => {
  const enabled = await isPostingEnabled(client, companyId);
  if (!enabled) return POSTING_DISABLED;

  const built = typeof buildLines === "function" ? buildLines() : { lines: entry.lines };
  if (built?.error) {
    return { posted: false, error: built.error, code: LEDGER_POSTING_FAILED };
  }
  // A document that genuinely has no money in it (a zero bill, a return of nothing) posts nothing
  // and is not an error: an entry of nothing is not an entry.
  if (!built?.lines || built.lines.length === 0) {
    return { posted: false, skipped: true, reason: "NOTHING_TO_POST" };
  }

  const result = await postJournalEntry(client, { ...entry, companyId, lines: built.lines });
  if (result.error) {
    return { posted: false, error: result.error, code: result.code || LEDGER_POSTING_FAILED };
  }
  return { posted: true, replayed: result.replayed === true, entry: result.entry, lines: result.lines };
};

/**
 * Reverse what a document posted, because the document has been cancelled or is being edited.
 *
 * A document that never posted (the switch was off when it was written, or it was written before
 * the ledger existed) has nothing to reverse, and that is not a failure: the whole point of the
 * `posting_enabled` switch is that the books start somewhere, and a shop's older bills are
 * accounted for by the opening journal, not by being reversed one at a time.
 */
const reverseDocumentEntry = async (client, {
  companyId = null,
  sourceModule,
  sourceRef,
  sourceEvent = "CREATE",
  reason,
  createdBy = null,
  transactionDate = null,
} = {}) => {
  const enabled = await isPostingEnabled(client, companyId);
  if (!enabled) return POSTING_DISABLED;

  // `sourceEvent: null` means "whatever this document last posted", which is what a cancellation
  // and an edit both need: a bill edited twice has a CREATE entry already reversed and an EDIT
  // entry standing, and reversing the CREATE again would leave the EDIT counted for ever.
  const existing = sourceEvent
    ? await client.query(
        `SELECT id, status FROM journal_entries
         WHERE source_module = $1 AND source_ref = $2 AND source_event = $3`,
        [sourceModule, String(sourceRef), sourceEvent]
      )
    : await client.query(
        `SELECT id, status FROM journal_entries
         WHERE source_module = $1 AND source_ref = $2
           AND status = 'POSTED' AND reversal_of_entry_id IS NULL
         ORDER BY id DESC
         LIMIT 1`,
        [sourceModule, String(sourceRef)]
      );
  const entry = existing.rows[0];
  if (!entry) return { posted: false, skipped: true, reason: "NEVER_POSTED" };
  if (String(entry.status || "").toUpperCase() === "REVERSED") {
    return { posted: false, skipped: true, reason: "ALREADY_REVERSED" };
  }

  const result = await reverseJournalEntry(client, {
    entryId: entry.id,
    reason,
    createdBy,
    transactionDate,
  });
  if (result.error) {
    return { posted: false, error: result.error, code: result.code || LEDGER_POSTING_FAILED };
  }
  return { posted: true, entry: result.entry, reversedEntryId: result.reversedEntryId };
};

/*
 * The document conventions, in one place: which module name, which voucher type and which event a
 * document posts under. They are part of the duplicate guard -- `UNIQUE (source_module, source_ref,
 * source_event)` -- so they must be spelled the same way by every call site, for ever. A bill
 * posted as "sales/171" today and "sale/171" after a refactor is a bill posted twice.
 */
const SOURCE_MODULES = Object.freeze({
  SALE: "sales",
  SALE_RETURN: "sale_returns",
  CUSTOMER_RECEIPT: "customer_payments",
  PURCHASE: "purchases",
  SUPPLIER_PAYMENT: "supplier_payments",
  WASTE: "waste_entries",
  CAPITAL: "capital_entries",
  EXPENSE: "expenses",
  CONTRA: "contra_entries",
  STOCK_TRANSFER: "inventory_transfers",
  STOCK_ADJUSTMENT: "stock_adjustments",
  CASH_SESSION: "cash_sessions",
  SETTLEMENT: "payment_settlements",
  FIXED_ASSET: "fixed_assets",
  // One depreciation charge, keyed by its own row: a monthly run writes one per asset, and keying
  // by the asset alone would make December's charge look like a replay of November's.
  DEPRECIATION: "depreciation_charges",
  // Every document that is the lot itself: opening stock, quantity added to an opening lot, and a
  // lot taken out of or put back into use. One module name, one source ref -- the lot's id -- and
  // the event says which of them happened.
  INVENTORY_LOT: "inventory_batches",
  // Two firms' accounts settled against each other. Not a table: the document lives as one
  // `customer_payments` row and one `supplier_payments` row sharing a `set_off_ref`, and that ref
  // is the source ref. Keying it to either table would make one half the document and the other
  // half nothing.
  SET_OFF: "party_set_offs",
});

/**
 * Stock dispatched from one shop towards another.
 *
 * `movements` is what the stock effect actually did, one entry per lot: the route cannot work it
 * out afterwards, so `applyTransferStockEffect` hands it back. `event` must be distinct per
 * action, because a transfer can be received in several parts and each part is its own voucher --
 * the transfer's event row id is what makes it distinct.
 */
const postStockTransferDispatch = (client, { transferId, movements = [], event, context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "STOCK_TRANSFER",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.STOCK_TRANSFER,
    sourceRef: transferId,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => stockTransferDispatchLines({ movements }),
  });

/** Stock taken in at the other shop, or sent back and taken in again at the first. */
const postStockTransferReceipt = (client, { transferId, movements = [], event, context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "STOCK_TRANSFER",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.STOCK_TRANSFER,
    sourceRef: transferId,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => stockTransferReceiptLines({ movements }),
  });

/** A physical count written onto a lot. `costAmount` is signed: plus found, minus missing. */
const postStockAdjustmentEntry = (client, { adjustmentId, costAmount, inventoryBatchId = null, productId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "STOCK_ADJUSTMENT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.STOCK_ADJUSTMENT,
    sourceRef: adjustmentId,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => stockAdjustmentLines({ costAmount, inventoryBatchId, productId }),
  });

/**
 * Stock the shop already had, entered as an opening lot, or added to one later.
 *
 * Only opening-stock lots reach this door: a lot a purchase bill owns is posted by the bill, and
 * `addInventoryLotQuantityHandler` refuses a bill-owned lot outright.
 */
const postOpeningStockEntry = (client, { batchId, costAmount, productId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "OPENING_STOCK",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.INVENTORY_LOT,
    sourceRef: batchId,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => openingStockLines({ costAmount, inventoryBatchId: batchId, productId }),
  });

/**
 * A lot taken out of use, or put back into it.
 *
 * Deactivating a lot leaves its `remaining_qty` where it was and writes an OUT movement for the
 * whole balance, and every valuation query skips a cancelled lot -- so without an entry here the
 * value of that stock would leave the books with nothing to show for it. `costAmount` is signed
 * the same way as an adjustment: minus when the lot goes out of use, plus when it comes back.
 */
const postLotStatusEntry = (client, { batchId, costAmount, productId = null, event, context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "STOCK_ADJUSTMENT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.INVENTORY_LOT,
    sourceRef: batchId,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => stockAdjustmentLines({ costAmount, inventoryBatchId: batchId, productId }),
  });

/** A bill. `sale` is the row as the handler holds it, with its payment rows alongside. */
const postSaleEntry = (client, { sale, payments = [], event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "SALES",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.SALE,
    sourceRef: sale?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      saleEntryLines({
        totalAmount: sale?.total_amount,
        otherChargesAmount: sale?.other_charges_amount,
        totalCost: sale?.total_cost,
        payments,
        paymentMode: sale?.payment_mode,
        customerId: sale?.customer_id ?? null,
      }),
  });

/** A bill cancelled, or the old version of a bill being edited. */
const reverseSaleEntry = (client, { saleId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SALE,
    sourceRef: saleId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** A sale return. */
const postSaleReturnEntry = (client, { saleReturn, customerId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "SALE_RETURN",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.SALE_RETURN,
    sourceRef: saleReturn?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      saleReturnEntryLines({
        totalReturnAmount: saleReturn?.total_return_amount,
        totalCostAmount: saleReturn?.total_cost_amount,
        refundType: saleReturn?.refund_type,
        customerId,
      }),
  });

/** A sale return cancelled. */
const reverseSaleReturnEntry = (client, { returnId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SALE_RETURN,
    sourceRef: returnId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/**
 * A purchase bill. `purchase` is the row as the handler holds it after its totals are final --
 * which on the join and completion paths is only after a later UPDATE, so the caller must post
 * from the row it read back, never from the figures it sent.
 */
const postPurchaseEntry = (client, { purchase, supplierId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "PURCHASE",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.PURCHASE,
    sourceRef: purchase?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      purchaseEntryLines({
        netPayable: purchase?.net_payable,
        paidAmount: purchase?.paid_amount,
        supplierId: supplierId ?? purchase?.supplier_id ?? null,
        paymentMode: purchase?.payment_mode ?? context.paymentMode ?? null,
      }),
  });

/** A purchase bill cancelled, absorbed into another bill, or being edited. */
const reversePurchaseEntry = (client, { purchaseId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.PURCHASE,
    sourceRef: purchaseId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** Waste. */
const postWasteEntry = (client, { wasteEntry, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "WASTE",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.WASTE,
    sourceRef: wasteEntry?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => wasteEntryLines({ costAmount: wasteEntry?.cost_amount }),
  });

/** Waste cancelled: the stock came back, so the entry comes back off the books. */
const reverseWasteEntry = (client, { wasteEntryId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.WASTE,
    sourceRef: wasteEntryId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** Capital introduced, drawings, a loan or a deposit. */
const postCapitalEntry = (client, { capitalEntry, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "CAPITAL",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.CAPITAL,
    sourceRef: capitalEntry?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      capitalEntryLines({
        entryType: capitalEntry?.entry_type,
        amount: capitalEntry?.amount,
        interestAmount: capitalEntry?.interest_amount,
        paymentMode: capitalEntry?.payment_mode,
      }),
  });

/** One of those cancelled. */
const reverseCapitalEntry = (client, { capitalEntryId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.CAPITAL,
    sourceRef: capitalEntryId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/**
 * A cash day closed: the difference between what was counted and what the books expected.
 *
 * Posted the same way every other document is -- inside the close's own transaction, through this
 * one door -- so a day cannot be recorded as counted while its difference stayed out of the books.
 */
const postCashSessionEntry = (client, { session, event = "CLOSE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "CASH_COUNT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.CASH_SESSION,
    sourceRef: session?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      cashCountDifferenceLines({
        expectedAmount: session?.expected_amount,
        countedAmount: session?.counted_amount,
      }),
  });

/** A close taken back, so the day can be counted again. */
const reverseCashSessionEntry = (client, { sessionId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.CASH_SESSION,
    sourceRef: sessionId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/**
 * A gateway settlement: UPI or card money reaching the bank, less what the gateway kept.
 *
 * Posted through this one door like every other document, inside the settlement's own transaction:
 * a settlement saved while its posting failed would leave the clearing account holding money the
 * bank already has, which is the disagreement this whole track exists to make impossible.
 */
const postSettlementEntry = (client, { settlement, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "SETTLEMENT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.SETTLEMENT,
    sourceRef: settlement?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      settlementEntryLines({
        mode: settlement?.settlement_mode,
        grossAmount: settlement?.gross_amount,
        chargesAmount: settlement?.charges_amount,
      }),
  });

/** One of those cancelled: the money goes back to "not yet settled". */
const reverseSettlementEntry = (client, { settlementId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SETTLEMENT,
    sourceRef: settlementId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/* A piece of equipment bought: its cost onto the balance sheet, not into a month's expenses. */
const postFixedAssetEntry = (client, { asset, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "FIXED_ASSET",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.FIXED_ASSET,
    sourceRef: asset?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      fixedAssetPurchaseLines({
        costAmount: asset?.cost_amount,
        paymentMode: asset?.payment_mode,
      }),
  });

/* One month's share of one asset's cost. */
const postDepreciationEntry = (client, { charge, asset = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "DEPRECIATION",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.DEPRECIATION,
    sourceRef: charge?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? (asset?.asset_name ? `Depreciation: ${asset.asset_name}` : null),
    createdBy: context.createdBy ?? null,
    buildLines: () => depreciationLines({ amount: charge?.charge_amount }),
  });

/* Equipment sold or scrapped: cost off, written-off half off, and the difference named. */
const postFixedAssetDisposalEntry = (client, { asset, accumulatedAmount, event = "DISPOSE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "FIXED_ASSET_DISPOSAL",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.FIXED_ASSET,
    sourceRef: asset?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      fixedAssetDisposalLines({
        costAmount: asset?.cost_amount,
        accumulatedAmount,
        proceedsAmount: asset?.disposal_amount,
        paymentMode: asset?.disposal_payment_mode || "CASH",
      }),
  });

/** A piece of equipment cancelled: it was never bought, so the cost comes back off. */
const reverseFixedAssetEntry = (client, { assetId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.FIXED_ASSET,
    sourceRef: assetId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** A payment to a supplier, with any rebate it earned. */
const postSupplierPaymentEntry = (client, { payment, supplierId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "SUPPLIER_PAYMENT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.SUPPLIER_PAYMENT,
    sourceRef: payment?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      supplierPaymentEntryLines({
        amount: payment?.payment_amount,
        rebateAmount: payment?.rebate_amount,
        paymentMode: payment?.payment_mode,
        supplierId: supplierId ?? payment?.supplier_id ?? null,
      }),
  });

/** A supplier payment cancelled or edited. */
const reverseSupplierPaymentEntry = (client, { paymentId, event = null, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SUPPLIER_PAYMENT,
    sourceRef: paymentId,
    sourceEvent: event,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/**
 * A purchase bill whose money has just changed: completed, edited, or joined with another bill.
 *
 * Every one of those paths is the same shape. Whatever the bill (and any bill absorbed into it)
 * already stood for in the books is reversed, and the bill as it now stands is posted under an
 * event of its own. A bill that had never posted -- an arrival, or anything written before the
 * ledger was switched on -- simply posts for the first time.
 *
 * `absorbedIds` are bills this one has swallowed. Their rows are cancelled, so their entries must
 * come off the books or the day would be counted twice.
 */
const postPurchaseBillRestated = async (client, {
  purchase,
  supplierId = null,
  absorbedIds = [],
  reason,
  context = {},
} = {}) => {
  for (const absorbedId of absorbedIds) {
    if (!absorbedId || String(absorbedId) === String(purchase?.id)) continue;
    const absorbed = await reversePurchaseEntry(client, {
      purchaseId: absorbedId,
      reason: `Bill ${absorbedId} joined into bill ${purchase?.id}: ${reason}`,
      context,
    });
    if (absorbed.error) return absorbed;
  }
  const reversal = await reversePurchaseEntry(client, { purchaseId: purchase?.id, reason, context });
  if (reversal.error) return reversal;
  return postPurchaseEntry(client, {
    purchase,
    supplierId,
    // Deterministic, so a replayed request finds the entry it already wrote instead of a second
    // one: the id of the entry this restatement replaced.
    event: reversal.posted ? `RESTATE:${reversal.reversedEntryId}` : "CREATE",
    context,
  });
};

/** An expense. */
const postExpenseEntry = (client, { expense, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "EXPENSE",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.EXPENSE,
    sourceRef: expense?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      expenseEntryLines({
        amount: expense?.amount,
        category: expense?.category,
        paymentMode: expense?.payment_mode,
      }),
  });

/** An expense edited or cancelled: what it stood for comes off, and the new version goes on. */
const restateExpenseEntry = async (client, { expense, reason, context = {} } = {}) => {
  const reversal = await reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.EXPENSE,
    sourceRef: expense?.id,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });
  if (reversal.error) return reversal;
  return postExpenseEntry(client, {
    expense,
    event: reversal.posted ? `RESTATE:${reversal.reversedEntryId}` : "CREATE",
    context,
  });
};

const reverseExpenseEntry = (client, { expenseId, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.EXPENSE,
    sourceRef: expenseId,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** Cash moved to the bank or back. */
const postContraEntry = (client, { contraEntry, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "CONTRA",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.CONTRA,
    sourceRef: contraEntry?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      contraEntryLines({ contraType: contraEntry?.contra_type, amount: contraEntry?.amount }),
  });

/** A receipt from a customer. */
const postCustomerReceiptEntry = (client, { receipt, customerId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "RECEIPT",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.CUSTOMER_RECEIPT,
    sourceRef: receipt?.id,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () =>
      customerReceiptEntryLines({
        amount: receipt?.payment_amount,
        paymentMode: receipt?.payment_mode,
        customerId: customerId ?? receipt?.customer_id ?? null,
      }),
  });

/**
 * A set-off between one firm's two accounts. One voucher, keyed by the `set_off_ref` its two
 * operational halves share, because neither half is the document on its own.
 */
const postSetOffEntry = (client, { setOffRef, amount, customerId = null, supplierId = null, event = "CREATE", context = {} } = {}) =>
  postDocumentEntry(client, {
    companyId: context.companyId ?? null,
    branchId: context.branchId ?? null,
    operationalLocationId: context.operationalLocationId ?? null,
    voucherType: "SET_OFF",
    transactionDate: context.transactionDate,
    sourceModule: SOURCE_MODULES.SET_OFF,
    sourceRef: setOffRef,
    sourceEvent: event,
    idempotencyKey: context.idempotencyKey ?? null,
    narration: context.narration ?? null,
    createdBy: context.createdBy ?? null,
    buildLines: () => setOffEntryLines({ amount, customerId, supplierId }),
  });

/** A set-off cancelled: the one voucher is reversed, never the halves. */
const reverseSetOffEntry = (client, { setOffRef, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SET_OFF,
    sourceRef: setOffRef,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** A receipt edited: reversed and posted again at its new figures. */
const restateCustomerReceiptEntry = async (client, { receipt, customerId = null, reason, context = {} } = {}) => {
  const reversal = await reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.CUSTOMER_RECEIPT,
    sourceRef: receipt?.id,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });
  if (reversal.error) return reversal;
  return postCustomerReceiptEntry(client, {
    receipt,
    customerId,
    event: reversal.posted ? `RESTATE:${reversal.reversedEntryId}` : "CREATE",
    context,
  });
};

const reverseCustomerReceiptEntry = (client, { receiptId, reason, context = {} } = {}) =>
  reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.CUSTOMER_RECEIPT,
    sourceRef: receiptId,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });

/** A supplier payment edited: reversed and posted again. */
const restateSupplierPaymentEntry = async (client, { payment, supplierId = null, reason, context = {} } = {}) => {
  const reversal = await reverseDocumentEntry(client, {
    companyId: context.companyId ?? null,
    sourceModule: SOURCE_MODULES.SUPPLIER_PAYMENT,
    sourceRef: payment?.id,
    sourceEvent: null,
    reason,
    createdBy: context.createdBy ?? null,
    transactionDate: context.transactionDate ?? null,
  });
  if (reversal.error) return reversal;
  return postSupplierPaymentEntry(client, {
    payment,
    supplierId,
    event: reversal.posted ? `RESTATE:${reversal.reversedEntryId}` : "CREATE",
    context,
  });
};

module.exports = {
  LEDGER_POSTING_FAILED,
  POSTING_CODES,
  SOURCE_MODULES,
  isPostingEnabled,
  postCapitalEntry,
  postCashSessionEntry,
  postContraEntry,
  postCustomerReceiptEntry,
  postDocumentEntry,
  postExpenseEntry,
  postLotStatusEntry,
  postOpeningStockEntry,
  postPurchaseBillRestated,
  postPurchaseEntry,
  postSaleEntry,
  postSaleReturnEntry,
  postSetOffEntry,
  postSettlementEntry,
  postStockAdjustmentEntry,
  postStockTransferDispatch,
  postStockTransferReceipt,
  postSupplierPaymentEntry,
  postWasteEntry,
  restateCustomerReceiptEntry,
  restateExpenseEntry,
  restateSupplierPaymentEntry,
  reverseCapitalEntry,
  reverseCashSessionEntry,
  reverseCustomerReceiptEntry,
  reverseDocumentEntry,
  reverseExpenseEntry,
  reversePurchaseEntry,
  reverseSaleEntry,
  reverseSaleReturnEntry,
  reverseSetOffEntry,
  postDepreciationEntry,
  postFixedAssetDisposalEntry,
  postFixedAssetEntry,
  reverseFixedAssetEntry,
  reverseSettlementEntry,
  reverseSupplierPaymentEntry,
  reverseWasteEntry,
};
