"use strict";

/**
 * A lot that a sale has all but emptied closes itself, and the grams are written off as a weighing
 * difference (25 Dec 2026).
 *
 * ## What was wrong
 *
 * A 10 kg papaya lot sells 9.970 kg. The basket is empty, there is nothing left to weigh out of it,
 * and 0.030 kg stands in the stock list, in POS and in the valuation for ever. The owner: "thda
 * thda ekdum minimal count krta he". Every lot in the shop collects its own few grams, and nobody
 * is going to open a waste entry for 30 g a hundred times a week.
 *
 * ## What is pinned here
 *
 * Against the real schema -- `initializeDatabase()`'s own SQL and then every registered cloud
 * migration, applied to PGlite -- with real bills rung through the real routes:
 *
 *   - a sale that leaves under 50 g in a lot of a KG product closes the lot: balance 0, out of POS,
 *     and the leftover recorded as a WEIGHING_DIFFERENCE waste entry at landed cost, with the lot
 *     trail `lotHistory.js` reads and a waste cancel requires;
 *   - 300 g is left alone -- that is fruit;
 *   - a lot of a product sold by the piece, box or dozen is never closed;
 *   - a lot that *arrived* holding under 50 g and has sold nothing is never closed, because
 *     `purchase_qty - remaining_qty` is what this backend reads as "already used" and closing a
 *     fresh lot would refuse that purchase's cancel for ever;
 *   - the ledger gets the entry, under its own source event; a cost that rounds to zero posts
 *     nothing and is not a failure;
 *   - a bill cancel, a bill edit and a sale return each put `remaining_qty` back exactly where it
 *     would have been had the close never happened, and cancel the waste row with a reason;
 *   - a replayed sync operation does not write the waste entry twice.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  loadServerApp,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");

loadServerApp();
const server = require("./server");
const lotHistory = require("./lotHistory");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

const bootstrapStatements = () => {
  const opener = "await pool.query(`";
  const start = SOURCE.indexOf(opener, SOURCE.indexOf("const initializeDatabase = async")) + opener.length;
  const end = SOURCE.indexOf("`);", start);
  const sql = SOURCE.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
  const { migrationFiles } = require("../scripts/run-cloud-migrations.js");
  return [sql, ...migrationFiles.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))];
};
const BOOTSTRAP = bootstrapStatements();

/**
 * One papaya sold by the kilo and one coconut sold by the piece, each with a 10-unit lot at 100.
 *
 * Lot 500 is the papaya's. Lot 502 is the coconut's. Lot 503 is a papaya lot that *arrived* holding
 * 30 g -- the end of a crate, taken in as it was -- and has sold nothing.
 */
const SEED = `
  INSERT INTO companies (id, company_name, company_code) VALUES (1, 'Test shop', 'TEST-1')
    ON CONFLICT (id) DO NOTHING;
  UPDATE branches SET company_id = 1;
  INSERT INTO operational_locations (id, company_id, branch_id, location_code, location_name)
    VALUES (1, 1, 1, 'MAIN', 'Main counter') ON CONFLICT DO NOTHING;
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Papaya', 'KG', 'LOCAL', 1, TRUE, 50),
    (11, 'Coconut', 'PIECE', 'LOCAL', 1, TRUE, 40);
  UPDATE products SET global_id = 'product-' || id::TEXT WHERE id IN (10, 11);
  INSERT INTO inventory_batches (id, product_id, branch_id, batch_no, purchase_qty, remaining_qty, purchase_rate, purchase_date, lot_name, company_id)
  VALUES
    (500, 10, 1, 'B-500', 10, 10, 100, '2026-12-01', 'LOT-A', 1),
    (502, 11, 1, 'B-502', 10, 10, 100, '2026-12-01', 'LOT-C', 1),
    (503, 10, 1, 'B-503', 0.03, 0.03, 100, '2026-12-05', 'LOT-D', 1);
  UPDATE inventory_batches SET operational_location_id = 1 WHERE id IN (500, 502, 503);
`;

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  for (const statement of BOOTSTRAP) await db.exec(statement);
  await db.exec(SEED);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    const result = await db.query(sql, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  setConnectionResponder(() => ({ query, release: () => {} }));
  try {
    return await run({ db, query });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let counter = 0;
const call = async (handler, {
  body = {},
  params = {},
  query = {},
  context = undefined,
  key = null,
  // The Owner unless a test names somebody else -- the sweep is Owner/Admin only, so a Cashier's
  // refusal has to be driven with a real Cashier row.
  auth = { userId: 1, branchId: 1, companyId: 1 },
} = {}) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  counter += 1;
  await handler({
    auth,
    body: { idempotency_key: key || `lot-auto-close-test-${counter}`, ...body },
    params,
    query,
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

const lot = async (db, id) => (await db.query("SELECT remaining_qty, waste_qty, purchase_qty FROM inventory_batches WHERE id = $1", [id])).rows[0];
const wasteRows = async (db) => (await db.query("SELECT * FROM waste_entries ORDER BY id")).rows;
const num = (value) => Number(value);

/** A bill for `quantity` of the papaya, from lot 500 unless another is named. */
const bill = (quantity, extra = {}) => ({
  branch_id: 1,
  invoice_discount: 0,
  items: [{ product_id: 10, inventory_batch_id: 500, quantity, discount_amount: 0 }],
  payments: [{ mode: "CASH", amount: Math.round(quantity * 50 * 100) / 100 }],
  ...extra,
});

const ringBill = (quantity, extra = {}, options = {}) =>
  call(server.createSaleHandler, { body: bill(quantity, extra), ...options });

// -------------------------------------------------------------------------------------------
// Closing, and not closing
// -------------------------------------------------------------------------------------------

test("a sale that leaves 30 g in a kilo lot closes it and writes the grams off as tol ka farak", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));

    const after = await lot(db, 500);
    assert.equal(num(after.remaining_qty), 0, "the lot is closed, not left holding 0.030");
    assert.equal(num(after.waste_qty), 0.03, "and the grams are counted as waste");

    const entries = await wasteRows(db);
    assert.equal(entries.length, 1, "exactly one entry, written by nobody pressing anything");
    const entry = entries[0];
    assert.equal(entry.waste_type, "WEIGHING_DIFFERENCE");
    assert.equal(num(entry.quantity), 0.03);
    // 0.030 kg at the lot's landed cost of 100 = 3.00, the same costing a sale line takes.
    assert.equal(num(entry.cost_amount), 3);
    assert.equal(num(entry.auto_close_sale_id), num(sale.body.sale.id), "the bill that did it");
    assert.equal(num(entry.auto_closed_lot_id), 500);
    assert.equal(num(entry.product_id), 10);
    assert.equal(num(entry.branch_id), 1);
    assert.equal(entry.waste_status, "ACTIVE");
    // Short, and in grams: the waste register's Notes column cuts a long line off at the edge, and
    // the type beside it already reads "Tol ka farak (weighing)".
    assert.match(entry.remarks, /LOT-A/, "the note names the lot");
    assert.match(entry.remarks, /30 g left/, "and says what was left, in grams");
    assert.ok(entry.remarks.length <= 80, `the note must stay short, got ${entry.remarks.length} characters`);

    // The trail is mandatory: lotHistory reads it, and cancelWasteEntryHandler refuses without it.
    assert.deepEqual(entry.lot_allocations, [{
      inventory_batch_id: 500,
      // Filled in by the schema's own default, as every lot's is.
      inventory_batch_global_id: "inventory-lot-500",
      lot_name: "LOT-A",
      quantity: 0.03,
      cost_amount: 3,
    }]);

    const movements = (await db.query(
      "SELECT transaction_type, quantity FROM stock_transactions WHERE product_id = 10 ORDER BY id"
    )).rows;
    assert.deepEqual(
      movements.map((row) => [row.transaction_type, num(row.quantity)]),
      [["OUT", 9.97], ["OUT", 0.03]],
      "the stock reports see the write-off, not just the sale"
    );
  });
});

test("the lot history shows the weighing difference against the lot", async () => {
  await withDatabase(async ({ db, query }) => {
    await ringBill(9.97);
    const waste = (await query(lotHistory.wasteSql, ["500"])).rows;
    assert.equal(waste.length, 1, "the lot's own history shows the write-off");
    assert.equal(num(waste[0].quantity), 0.03);
    assert.equal(num(waste[0].cost_amount), 3);
    assert.equal(waste[0].waste_type, "WEIGHING_DIFFERENCE");
    assert.equal(waste[0].waste_status, "ACTIVE");
  });
});

test("300 g left in the lot is fruit, and is left alone", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.7);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 0.3, "still on sale");
    assert.equal((await wasteRows(db)).length, 0, "and nothing was written off");
  });
});

test("a lot of a product sold by the piece is never closed, however little is left", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await call(server.createSaleHandler, {
      body: {
        branch_id: 1,
        invoice_discount: 0,
        items: [{ product_id: 11, inventory_batch_id: 502, quantity: 9.98, discount_amount: 0 }],
        payments: [{ mode: "CASH", amount: 399.2 }],
      },
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(num((await lot(db, 502)).remaining_qty), 0.02, "0.02 of a coconut is a figure to look at, not a weighing difference");
    assert.equal((await wasteRows(db)).length, 0);
  });
});

test("a lot that arrived under 50 g and has sold nothing is never closed", async () => {
  await withDatabase(async ({ db }) => {
    // Rung off another lot, then the fresh 30 g lot is put in front of the auto-close as a lot the
    // bill touched. A real bill cannot produce this -- taking anything out of the lot is selling
    // from it -- so the guard is checked where it lives: `remaining_qty < purchase_qty`.
    const sale = await ringBill(1);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.sale.id;
    const itemId = (await db.query("SELECT id FROM sale_items WHERE sale_id = $1 ORDER BY id LIMIT 1", [saleId])).rows[0].id;
    await db.query(
      "INSERT INTO sale_batch_allocations (sale_item_id, inventory_batch_id, quantity, purchase_rate, cost_amount) VALUES ($1, 503, 0.001, 100, 0.1)",
      [itemId]
    );

    const result = await server.autoCloseEmptiedLotsForSale(
      { query: async (text, values) => db.query(String(typeof text === "object" && text ? text.text : text), values || []) },
      { saleId, createdBy: 1, branchId: 1, companyId: 1, transactionDate: "2026-12-25" }
    );
    assert.deepEqual(result.closed, [], "a lot that has sold nothing is not an emptied lot");
    assert.equal(num((await lot(db, 503)).remaining_qty), 0.03, "and its purchase can still be cancelled");
    assert.equal((await wasteRows(db)).length, 0);
  });
});

test("the threshold is one number, exported, and it is 50 grams", () => {
  assert.equal(server.LOT_AUTO_CLOSE_MAX_KG, 0.05);
  assert.match(SOURCE, /frontend\/src\/local\/lotAutoClose\.js/, "the comment says where the frontend keeps the same number");
});

test("the new waste type reads as words, and DAAGI still reads as it always has", () => {
  assert.equal(server.wasteTypeInWords("WEIGHING_DIFFERENCE"), "Tol ka farak (weighing difference)");
  assert.equal(server.wasteTypeInWords("DAAGI"), "DAAGI");
});

// -------------------------------------------------------------------------------------------
// The ledger
// -------------------------------------------------------------------------------------------

const enablePosting = (db) => db.query(
  `INSERT INTO accounting_settings (company_id, posting_enabled) VALUES (1, TRUE)
   ON CONFLICT (company_id) DO UPDATE SET posting_enabled = TRUE`
);

test("the write-off reaches the ledger under its own source event", async () => {
  await withDatabase(async ({ db }) => {
    await enablePosting(db);
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const entries = (await db.query(
      "SELECT source_module, source_ref, source_event, total_debit_paise FROM journal_entries WHERE source_module = 'waste_entries' ORDER BY id"
    )).rows;
    assert.equal(entries.length, 1, "the waste is posted, and only once");
    assert.equal(entries[0].source_event, "AUTO_CLOSE:500", "its own event: the bill's own key is already spent");
    assert.equal(num(entries[0].total_debit_paise), 300, "3.00 at landed cost");
    const accounts = (await db.query(
      `SELECT a.system_key, l.debit_paise, l.credit_paise
       FROM journal_entry_lines l
       JOIN ledger_accounts a ON a.id = l.ledger_account_id
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.source_module = 'waste_entries'
       ORDER BY l.line_no`
    )).rows;
    assert.deepEqual(accounts.map((row) => [row.system_key, num(row.debit_paise), num(row.credit_paise)]), [
      ["WASTAGE", 300, 0],
      ["INVENTORY", 0, 300],
    ]);
  });
});

test("a leftover that costs nothing posts nothing, and that is not a failure", async () => {
  await withDatabase(async ({ db }) => {
    await enablePosting(db);
    // A lot taken in at no cost -- a sample crate. Its grams are still written off, at 0.00.
    await db.query("UPDATE inventory_batches SET purchase_rate = 0 WHERE id = 500");
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body), "the bill is not refused by an entry of nothing");
    const entries = await wasteRows(db);
    assert.equal(entries.length, 1);
    assert.equal(num(entries[0].cost_amount), 0);
    assert.equal(num((await lot(db, 500)).remaining_qty), 0, "and the lot is still closed");
    const posted = (await db.query("SELECT id FROM journal_entries WHERE source_module = 'waste_entries'")).rows;
    assert.deepEqual(posted, [], "an entry of nothing is not an entry");
  });
});

// -------------------------------------------------------------------------------------------
// Every way back
// -------------------------------------------------------------------------------------------

test("cancelling the bill puts the lot back exactly as if it had never been closed", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.sale.id;

    const cancelled = await call(server.cancelSaleHandler, {
      params: { id: String(saleId) },
      body: { reason: "Wrong bill" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

    const after = await lot(db, 500);
    assert.equal(num(after.remaining_qty), 10, "all 10 back: the 9.970 sold and the 0.030 written off");
    assert.equal(num(after.waste_qty), 0);
    const entry = (await wasteRows(db))[0];
    assert.equal(entry.waste_status, "CANCELLED", "the row is never deleted");
    assert.match(entry.cancellation_reason, /lot was opened again/i, "in plain words");
    assert.equal(num(entry.cancelled_by), 1);
  });
});

test("editing the bill down reopens the lot and does not close it again", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.sale.id;

    const edited = await call(server.updateSaleHandler, {
      params: { id: String(saleId) },
      body: {
        reason: "Weighed again",
        branch_id: 1,
        invoice_discount: 0,
        items: [{ product_id: 10, inventory_batch_id: 500, quantity: 9, discount_amount: 0 }],
        payments: [{ mode: "CASH", amount: 450 }],
      },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 1, "1 kg back on sale, not 0.970");
    assert.equal(num((await lot(db, 500)).waste_qty), 0);
    const entries = await wasteRows(db);
    assert.equal(entries.length, 1, "no second write-off");
    assert.equal(entries[0].waste_status, "CANCELLED");
  });
});

test("editing the bill so it again leaves grams closes the lot once more", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.97);
    const saleId = sale.body.sale.id;
    const edited = await call(server.updateSaleHandler, {
      params: { id: String(saleId) },
      body: {
        reason: "Weighed again",
        branch_id: 1,
        invoice_discount: 0,
        items: [{ product_id: 10, inventory_batch_id: 500, quantity: 9.98, discount_amount: 0 }],
        payments: [{ mode: "CASH", amount: 499 }],
      },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 0);
    assert.equal(num((await lot(db, 500)).waste_qty), 0.02);
    const entries = await wasteRows(db);
    assert.equal(entries.length, 2, "the first is cancelled, the second stands");
    assert.equal(entries[0].waste_status, "CANCELLED");
    assert.equal(entries[1].waste_status, "ACTIVE");
    assert.equal(num(entries[1].quantity), 0.02);
  });
});

test("a sale return puts the leftover back as stock, not as a loss and stock both", async () => {
  await withDatabase(async ({ db }) => {
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.sale.id;
    const saleItemId = (await db.query("SELECT id FROM sale_items WHERE sale_id = $1 ORDER BY id LIMIT 1", [saleId])).rows[0].id;

    const returned = await call(server.createSaleReturnHandler, {
      body: {
        sale_id: saleId,
        return_reason: "Customer brought one kilo back",
        refund_type: "CASH_REFUND",
        items: [{ sale_item_id: saleItemId, return_quantity: 1 }],
      },
    });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));

    const after = await lot(db, 500);
    assert.equal(num(after.remaining_qty), 1.03, "the kilo returned and the 0.030 that was written off");
    assert.equal(num(after.waste_qty), 0);
    const entry = (await wasteRows(db))[0];
    assert.equal(entry.waste_status, "CANCELLED");
    assert.match(entry.cancellation_reason, /returned/i);
  });
});

// -------------------------------------------------------------------------------------------
// Replay
// -------------------------------------------------------------------------------------------

test("a replayed sale operation does not write the weighing difference twice", async () => {
  await withDatabase(async ({ db }) => {
    const context = {
      company_id: 1,
      branch_id: 1,
      operational_location_id: 1,
      assignment_generation: null,
      device_id: "device-1",
      user_id: 1,
    };
    const first = await ringBill(9.97, {}, { context, key: "replay-one" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const again = await ringBill(9.97, {}, { context, key: "replay-one" });
    assert.ok(again.status === 200 || again.status === 201, JSON.stringify(again.body));

    assert.equal((await wasteRows(db)).length, 1, "one bill, one write-off, however many times it is pushed");
    assert.equal(num((await lot(db, 500)).remaining_qty), 0);
    assert.equal(num((await lot(db, 500)).waste_qty), 0.03, "and the grams are not counted twice");
  });
});

test("cancelling the bill takes the write-off back off the books too", async () => {
  await withDatabase(async ({ db }) => {
    await enablePosting(db);
    const sale = await ringBill(9.97);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const cancelled = await call(server.cancelSaleHandler, {
      params: { id: String(sale.body.sale.id) },
      body: { reason: "Wrong bill" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const entries = (await db.query(
      "SELECT source_event, status FROM journal_entries WHERE source_module = 'waste_entries' ORDER BY id"
    )).rows;
    // The original is kept and marked, and a reversing entry stands beside it: the books still show
    // that the write-off happened and that it was taken back.
    assert.equal(entries.length, 2, JSON.stringify(entries));
    assert.equal(entries[0].status, "REVERSED");
    const balance = (await db.query(
      `SELECT COALESCE(SUM(l.debit_paise), 0) - COALESCE(SUM(l.credit_paise), 0) AS net
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE e.source_module = 'waste_entries' AND a.system_key = 'WASTAGE'`
    )).rows[0];
    assert.equal(Number(balance.net), 0, "nothing of the loss is left standing");
  });
});

// -------------------------------------------------------------------------------------------
// The leftovers that were already there: the one-time sweep (25 Dec 2026)
//
// The rule above only fires when a new bill touches a lot. The shop's old lots are full of grams no
// bill will ever touch again, so there is a dry run that promises and a press that writes.
// -------------------------------------------------------------------------------------------

/**
 * Old lots, each left as the shop actually left them.
 *
 * 600 and 601 are the ones that qualify: sold out of, holding grams, papaya, this shop. 602 holds
 * 300 g -- fruit. 603 is coconuts, counted not weighed. 605 was cancelled. 606 belongs to the
 * second shop. Lot 503 from the seed above arrived holding 30 g and has sold nothing.
 */
const OLD_LEFTOVERS = `
  INSERT INTO branches (id, branch_name, location) VALUES (2, 'Second shop', 'Across town')
    ON CONFLICT (id) DO NOTHING;
  UPDATE branches SET company_id = 1 WHERE id = 2;
  INSERT INTO inventory_batches (id, product_id, branch_id, batch_no, purchase_qty, remaining_qty, purchase_rate, purchase_date, lot_name, company_id)
  VALUES
    (600, 10, 1, 'B-600', 10, 0.03,  100, '2026-11-01', 'OLD-A', 1),
    (601, 10, 1, 'B-601', 20, 0.012,  50, '2026-11-02', 'OLD-B', 1),
    (602, 10, 1, 'B-602', 10, 0.3,   100, '2026-11-03', 'OLD-C', 1),
    (603, 11, 1, 'B-603', 10, 0.02,  100, '2026-11-04', 'OLD-D', 1),
    (605, 10, 1, 'B-605', 10, 0.02,  100, '2026-11-05', 'OLD-E', 1),
    (606, 10, 2, 'B-606', 10, 0.04,  100, '2026-11-06', 'OLD-F', 1);
  UPDATE inventory_batches SET batch_status = 'CANCELLED' WHERE id = 605;
  UPDATE inventory_batches SET operational_location_id = 1 WHERE id IN (600, 601, 602, 603, 605);
`;

/** 0.030 kg at 100 = 3.00, and 0.012 kg at 50 = 0.60. 0.042 kg and 3.60 in all. */
const QUALIFYING = { lots: 2, quantity: 0.042, value: 3.6 };

const preview = (options = {}) => call(server.listTinyLeftoverLotsHandler, options);
const sweep = (options = {}) => call(server.closeTinyLeftoverLotsHandler, options);

test("the dry run counts the leftover lots, their grams and their value, and writes nothing", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    const seen = await preview();
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.body.lot_count, QUALIFYING.lots, "only the two that were sold out of");
    assert.equal(seen.body.total_quantity, QUALIFYING.quantity);
    assert.equal(seen.body.total_value, QUALIFYING.value, "at landed cost, not at selling rate");
    assert.equal(seen.body.max_quantity_per_lot, 0.05);
    assert.equal(seen.body.nothing_to_close, false);
    assert.equal(seen.body.more_lots, 0);
    assert.deepEqual(
      seen.body.lots.map((row) => [row.lot_id, row.lot_name, row.product_name, row.grams, row.value]),
      [[600, "OLD-A", "Papaya", 30, 3], [601, "OLD-B", "Papaya", 12, 0.6]],
      "the screen can say which lots and what each one costs before anything is written"
    );
    assert.match(seen.body.message, /2 lots/);
    assert.match(seen.body.message, /0\.042 kg/);
    assert.match(seen.body.message, /₹3\.60/);

    // A dry run is a read.
    assert.equal((await wasteRows(db)).length, 0, "the preview wrote nothing");
    assert.equal(num((await lot(db, 600)).remaining_qty), 0.03, "and changed no lot");
  });
});

test("the sweep closes every leftover lot in one press, with the trail a bill's close writes", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    await enablePosting(db);
    const done = await sweep();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.closed_lot_count, QUALIFYING.lots);
    assert.equal(done.body.total_quantity, QUALIFYING.quantity);
    assert.equal(done.body.total_value, QUALIFYING.value);
    assert.equal(done.body.nothing_to_close, false);
    assert.match(done.body.message, /2 lots closed/);
    assert.match(done.body.message, /Tol ka farak/i, "plain words, not a raw enum");

    assert.equal(num((await lot(db, 600)).remaining_qty), 0, "closed");
    assert.equal(num((await lot(db, 600)).waste_qty), 0.03, "and the grams counted as waste");
    assert.equal(num((await lot(db, 601)).remaining_qty), 0);
    assert.equal(num((await lot(db, 601)).waste_qty), 0.012);

    const entries = await wasteRows(db);
    assert.equal(entries.length, 2, "one waste entry per lot, not one lumped entry");
    for (const entry of entries) {
      assert.equal(entry.waste_type, "WEIGHING_DIFFERENCE");
      assert.equal(entry.waste_status, "ACTIVE");
      assert.equal(entry.auto_close_sale_id, null, "no bill did this, so no bill may take it back");
      assert.equal(num(entry.branch_id), 1);
      assert.equal(num(entry.created_by), 1, "the Owner who pressed it");
      assert.match(entry.remarks, /clean-up of old leftovers/i, "the register says what it was");
      assert.match(entry.remarks, /no bill/i);
    }
    assert.equal(num(entries[0].auto_closed_lot_id), 600);
    assert.equal(num(entries[0].quantity), 0.03);
    assert.equal(num(entries[0].cost_amount), 3);
    assert.deepEqual(entries[0].lot_allocations, [{
      inventory_batch_id: 600,
      inventory_batch_global_id: "inventory-lot-600",
      lot_name: "OLD-A",
      quantity: 0.03,
      cost_amount: 3,
    }]);
    assert.equal(num(entries[1].auto_closed_lot_id), 601);
    assert.equal(num(entries[1].cost_amount), 0.6);

    const movements = (await db.query(
      "SELECT product_id, transaction_type, quantity FROM stock_transactions ORDER BY id"
    )).rows;
    assert.deepEqual(
      movements.map((row) => [num(row.product_id), row.transaction_type, num(row.quantity)]),
      [[10, "OUT", 0.03], [10, "OUT", 0.012]],
      "the stock reports see both write-offs"
    );

    const posted = (await db.query(
      "SELECT source_event, total_debit_paise FROM journal_entries WHERE source_module = 'waste_entries' ORDER BY id"
    )).rows;
    assert.deepEqual(
      posted.map((row) => [row.source_event, num(row.total_debit_paise)]),
      [["LOT_CLEANUP:600", 300], ["LOT_CLEANUP:601", 60]],
      "each lot is its own document in the books"
    );
  });
});

test("the sweep leaves alone 300 g, a piece lot, a cancelled lot, a fresh tiny lot and another shop's", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    const done = await sweep();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(num((await lot(db, 602)).remaining_qty), 0.3, "300 g is fruit");
    assert.equal(num((await lot(db, 603)).remaining_qty), 0.02, "0.02 of a coconut is a figure to look at");
    assert.equal(num((await lot(db, 605)).remaining_qty), 0.02, "a cancelled lot is not swept");
    assert.equal(num((await lot(db, 503)).remaining_qty), 0.03, "a lot that arrived tiny keeps its purchase's cancel");
    assert.equal(num((await lot(db, 606)).remaining_qty), 0.04, "and the other shop's lot is not this shop's to close");
    assert.equal(num((await lot(db, 500)).remaining_qty), 10, "a full lot is untouched");
    assert.deepEqual(
      (await wasteRows(db)).map((row) => num(row.auto_closed_lot_id)),
      [600, 601]
    );
  });
});

test("a sweep that finds nothing says so in words, and is not a bare zero", async () => {
  await withDatabase(async ({ db }) => {
    const seen = await preview();
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.body.lot_count, 0);
    assert.equal(seen.body.nothing_to_close, true, "a zero that the screen can tell from a failure");
    assert.match(seen.body.message, /nothing to clean up/i);

    const done = await sweep();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.closed_lot_count, 0);
    assert.equal(done.body.nothing_to_close, true);
    assert.match(done.body.message, /nothing was closed/i);
    assert.match(done.body.message, /unchanged/i);
    assert.equal((await wasteRows(db)).length, 0);
  });
});

test("a Cashier cannot sweep, and cannot even see the dry run", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    await db.exec(`
      INSERT INTO users (id, full_name, username, password_hash, role_id, branch_id, active)
      SELECT 7, 'Counter boy', 'cashier7', 'scrypt$not-a-real-hash', r.id, 1, TRUE
      FROM roles r WHERE r.role_name = 'Cashier';
    `);
    const cashier = { userId: 7, branchId: 1, companyId: 1 };

    const refusedSweep = await sweep({ auth: cashier });
    assert.equal(refusedSweep.status, 403, JSON.stringify(refusedSweep.body));
    assert.equal(refusedSweep.body.code, "LOT_CLEANUP_PERMISSION_REQUIRED");
    assert.match(refusedSweep.body.message, /Owner or Admin/);

    const refusedPreview = await preview({ auth: cashier });
    assert.equal(refusedPreview.status, 403, JSON.stringify(refusedPreview.body));

    assert.equal((await wasteRows(db)).length, 0, "nothing was written");
    assert.equal(num((await lot(db, 600)).remaining_qty), 0.03);
  });
});

test("a sweep cannot be aimed at another shop by naming it in the body", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    const refused = await sweep({ body: { branch_id: 2 } });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "LOT_CLEANUP_OTHER_SHOP");
    assert.equal(num((await lot(db, 606)).remaining_qty), 0.04);
    assert.equal((await wasteRows(db)).length, 0);
  });
});

test("a replayed sweep does not close the same grams twice", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    const context = {
      company_id: 1,
      branch_id: 1,
      operational_location_id: 1,
      assignment_generation: null,
      device_id: "device-1",
      user_id: 1,
    };
    const first = await sweep({ context, key: "sweep-replay-one" });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.closed_lot_count, 2);

    const again = await sweep({ context, key: "sweep-replay-one" });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.idempotent_replay, true, "the same press, answered again");
    assert.equal(again.body.closed_lot_count, 2, "and it reports what it did, not a second nothing");

    assert.equal((await wasteRows(db)).length, 2, "two lots, two entries, however many times it is pushed");
    assert.equal(num((await lot(db, 600)).waste_qty), 0.03, "the grams are not counted twice");

    const changes = (await db.query(
      "SELECT entity_type, entity_id FROM sync_change_log WHERE entity_type = 'waste_entry' ORDER BY change_id"
    )).rows;
    assert.equal(changes.length, 2, "and the counters are told once per entry");
  });
});

test("a swept entry can still be cancelled by hand, and the stock comes back", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(OLD_LEFTOVERS);
    await enablePosting(db);
    const done = await sweep();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const entryId = done.body.lots[0].waste_entry_id;
    assert.ok(entryId, "the answer names each entry it wrote");

    const cancelled = await call(server.cancelWasteEntryHandler, {
      params: { id: String(entryId) },
      body: { reason: "That lot still had fruit in it" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

    const after = await lot(db, 600);
    assert.equal(num(after.remaining_qty), 0.03, "the grams are stock again");
    assert.equal(num(after.waste_qty), 0, "and no longer waste");
    const entries = await wasteRows(db);
    assert.equal(entries[0].waste_status, "CANCELLED", "the row is marked, never deleted");
    assert.match(entries[0].cancellation_reason, /still had fruit/);
    assert.equal(entries[1].waste_status, "ACTIVE", "the other lot's write-off stands");

    const balance = (await db.query(
      `SELECT COALESCE(SUM(l.debit_paise), 0) - COALESCE(SUM(l.credit_paise), 0) AS net
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE e.source_module = 'waste_entries' AND e.source_ref = $1 AND a.system_key = 'WASTAGE'`,
      [String(entryId)]
    )).rows[0];
    assert.equal(Number(balance.net), 0, "and the loss is off the books");
  });
});
