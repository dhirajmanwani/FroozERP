"use strict";

/**
 * A cash purchase corrected to the mandi's credit (the owner, 1 Jan 2027):
 *
 *   "Now in the morning i thought i purchased chikku on cash and made an entry of that on cash and
 *    the product has also gone, what if i want to switch it to credit. The logic should be such
 *    that the cash that went out comes back again. And cash entry gets switched to credit section."
 *
 * ## What is pinned here
 *
 * Against the real schema (`initializeDatabase()`'s own SQL and then every registered cloud
 * migration, applied to PGlite), through the real handlers, with the ledger switched on so the
 * books are asserted and not assumed:
 *
 *   - the cash comes back: the bill's own `paid_amount`, `payment_mode` and `payment_date` are
 *     cleared -- which is exactly what the Cash Book's `FROM purchases p` arm is gated on -- and
 *     **no `supplier_payments` row is written**, because a second entry would return the cash twice;
 *   - the bill lands in the credit section owing the mandi firm: the mandi tax comes back on, the
 *     balance becomes the net payable, and the ledger no longer credits Cash in Hand for it;
 *   - "credit without mandi tax" is still available, and then the tax and the rebate both stay off;
 *   - a multi-fruit bill is repriced fruit by fruit, with no fruit taken off;
 *   - **stock already sold is recosted** -- the case the owner actually has -- so profit on what
 *     sold before the correction is not left reading off the cash bill's landed cost;
 *   - the bill can be re-pointed at the real mandi firm, and is refused when the firm chosen is the
 *     shop's own cash-purchase account;
 *   - CREDIT -> CASH, an already-credit bill, a pending arrival, a bill with a payment in Accounts
 *     and a closed month are each refused by name, and change nothing;
 *   - the goods are never taken from the request: `items`, `quantity` and `remove` sent by a client
 *     are ignored, and the lines are built from the bill's own stored `purchase_items`.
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

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

/** The SQL `initializeDatabase()` runs, then every cloud migration, as the runner applies them. */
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
 * The mandi firm the goods really came from (40), the shop's own cash-purchase account (77), two
 * fruits, the shop's 6% mandi tax on local fruit, and one rebate slab: 2% within 7 days.
 */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES
    (40, 'Mandi Traders', 1, 0),
    (77, 'Cash purchases account', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Chikku', 'KG', 'LOCAL', 1, TRUE, 150),
    (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 200);
  DELETE FROM mandi_tax_rules;
  INSERT INTO mandi_tax_rules (origin_type, tax_percent, active) VALUES ('LOCAL', 6, TRUE);
  DELETE FROM rebate_rules;
  INSERT INTO rebate_rules (id, rule_name, pay_within_days, rebate_percent, active)
    VALUES (1, 'Paid within 7 days', 7, 2, TRUE);
  INSERT INTO accounting_settings (company_id, posting_enabled) VALUES (1, TRUE)
    ON CONFLICT (company_id) DO UPDATE SET posting_enabled = TRUE;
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
    await db.exec("UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL");
    const location = (await db.query(
      "SELECT id FROM operational_locations WHERE company_id = 1 AND branch_id = 1 ORDER BY id LIMIT 1"
    )).rows[0] || (await db.query(
      `INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default)
       VALUES (1, 1, 'MAIN', 'Main counter', TRUE) RETURNING id`
    )).rows[0];
    return await run({
      db,
      context: {
        company_id: 1,
        branch_id: 1,
        operational_location_id: location.id,
        device_id: "FZDEV-PURCHASE-MODE-FIX",
        user_id: 1,
        assignment_generation: 1,
      },
    });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationCounter = 0;

const callHandler = async (handler, { context, body = {}, params = {} }) => {
  const out = { status: 200, body: undefined };
  const res = {
    status(code) { out.status = code; return this; },
    json(value) { out.body = value; return this; },
  };
  operationCounter += 1;
  await handler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: { idempotency_key: `purchase-mode-fix-${operationCounter}`, ...body },
    params,
    query: {},
    headers: {},
    v3OperationalContext: context,
  }, res);
  return out;
};

const save = (context, body) => callHandler(server.createPurchaseBillHandler, { context, body });

/** The correction under test: PUT /api/v3/purchases/:id/purchase-mode. */
const correct = (context, id, body) => callHandler(server.changePurchaseModeHandler, {
  context, params: { id: String(id) }, body: { reason: "Entered as cash by mistake", purchase_mode: "CREDIT", ...body },
});

const bill = async (db, id) => (await db.query("SELECT * FROM purchases WHERE id = $1", [id])).rows[0];
const itemsOf = async (db, id) =>
  (await db.query("SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id])).rows;
const lotsOf = async (db, id) =>
  (await db.query("SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id])).rows;
const countOf = async (db, sql, values = []) => Number((await db.query(sql, values)).rows[0].n);
const num = (value) => Number(value);

/**
 * 10 kg of chikku at 100, bought with cash at the gate, with 50 of freight so the gross is not the
 * basic: basic 1000 + freight 50 = 1050, no mandi tax and no rebate, paid in full on the day.
 */
const cashBill = (extra = {}) => ({
  branch_id: 1,
  supplier_id: 40,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_mode: "CASH",
  purchase_type: "CASH",
  payment_mode: "CASH",
  paid_amount: 1050,
  payment_date: "2026-12-28",
  purchase_date: "2026-12-28",
  freight_charges: 50,
  labour_charges: 0,
  other_charges: 0,
  purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
  ...extra,
});

/** A saved cash bill, with its id. */
const savedCashBill = async (context, extra = {}) => {
  const saved = await save(context, cashBill(extra));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  return saved.body.purchase_id;
};

// -------------------------------------------------------------------------------------------
// The correction itself
// -------------------------------------------------------------------------------------------

test("a cash purchase corrected to the mandi's credit: the cash comes back and the firm is owed", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);
    const before = await bill(db, id);
    assert.equal(before.purchase_mode, "CASH");
    assert.equal(num(before.paid_amount), 1050, "the cash left the drawer when it was entered");
    assert.equal(num(before.mandi_tax_amount), 0, "a cash purchase carries no mandi tax");

    const fixed = await correct(context, id, { supplier_id: 40, mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(after.purchase_mode, "CREDIT", "the bill now reads as the mandi's");
    assert.equal(after.mandi_tax_exempt, false, "the TRUE the mode derived is gone, so the tax is live again");
    assert.equal(num(after.basic_amount), 1000, "the goods are untouched");
    assert.equal(num(after.mandi_tax_percent), 6);
    assert.equal(num(after.mandi_tax_amount), 60, "the shop's 6% is charged again");
    assert.equal(num(after.gross_amount), 1110, "basic + tax + freight");
    assert.equal(num(after.rebate_amount), 0, "a credit bill earns its rebate in Accounts, not here");
    assert.equal(num(after.net_payable), 1110);

    // The cash coming back, which is the whole point.
    assert.equal(num(after.paid_amount), 0, "nothing has been paid on this bill any more");
    assert.equal(after.payment_mode, null, "and no cash mode is left on it");
    assert.equal(after.payment_date, null);
    assert.equal(num(after.balance_amount), 1110, "the mandi firm is owed the whole net");
    assert.equal(after.payment_status, "PENDING");
    assert.equal(after.purchase_type, "CREDIT");
    assert.equal(after.edit_reason, "Entered as cash by mistake");

    // The Cash Book's purchase arm is gated on exactly these two, so this is the cash coming back.
    assert.equal(
      await countOf(db, "SELECT COUNT(*)::INT AS n FROM purchases WHERE id = $1 AND COALESCE(paid_amount, 0) > 0 AND COALESCE(payment_mode, '') <> ''", [id]),
      0,
      "the bill no longer shows as cash paid out",
    );

    // The answer says it in money, not just "saved".
    assert.equal(fixed.body.purchase_mode, "CREDIT");
    assert.equal(fixed.body.cash_returned, 1050, "what came back into the drawer");
    assert.equal(fixed.body.now_owed, 1110, "what the mandi firm is now owed");
    assert.equal(fixed.body.mandi_tax_amount, 60);
    assert.equal(fixed.body.rebate_amount, 0);
    assert.equal(fixed.body.net_payable, 1110);
    assert.equal(fixed.body.paid_amount, 0);
    assert.equal(fixed.body.balance_amount, 1110);
    assert.equal(fixed.body.supplier_id, 40);
    assert.equal(fixed.body.supplier_name, "Mandi Traders");
    assert.equal(fixed.body.purchase_id, id);
  });
});

test("the cash is not returned twice: no supplier payment row is written, touched or needed", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);
    // A "Paid now" purchase never inserts one: the cash that went out lives on the purchase row.
    assert.equal(await countOf(db, "SELECT COUNT(*)::INT AS n FROM supplier_payments"), 0);

    // The entry the cash bill posted does take the cash out of the drawer, so the assertion after
    // the correction is not a question nobody asked.
    const cashOut = `
      SELECT COUNT(*)::INT AS n
      FROM journal_entry_lines l
      JOIN journal_entries e ON e.id = l.entry_id
      JOIN ledger_accounts a ON a.id = l.ledger_account_id
      WHERE e.source_module = 'purchases' AND e.source_ref = $1
        AND e.status = 'POSTED' AND e.reversal_of_entry_id IS NULL
        AND a.system_key = $2 AND l.credit_paise > 0
    `;
    assert.equal(await countOf(db, cashOut, [String(id), "CASH_IN_HAND"]), 1, "the cash bill credited Cash in Hand");

    const fixed = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
    assert.equal(
      await countOf(db, "SELECT COUNT(*)::INT AS n FROM supplier_payments"),
      0,
      "a compensating payment row would hand the cash back a second time",
    );
    assert.equal(
      await countOf(db, cashOut, [String(id), "CASH_IN_HAND"]),
      0,
      "and the live entry no longer takes cash out of the drawer",
    );
    // What the firm is owed stands in the books under them, which is what "the credit section" is.
    const owed = (await db.query(`
      SELECT l.credit_paise, l.party_type, l.party_id
      FROM journal_entry_lines l
      JOIN journal_entries e ON e.id = l.entry_id
      JOIN ledger_accounts a ON a.id = l.ledger_account_id
      WHERE e.source_module = 'purchases' AND e.source_ref = $1
        AND e.status = 'POSTED' AND e.reversal_of_entry_id IS NULL
        AND a.system_key = 'SUPPLIER_PAYABLE'
    `, [String(id)])).rows;
    assert.equal(owed.length, 1, "one line, for what is now owed");
    assert.equal(Number(owed[0].credit_paise), 111000, "1110.00 in paise");
    assert.equal(owed[0].party_type, "SUPPLIER");
    assert.equal(Number(owed[0].party_id), 40);
  });
});

test("credit without mandi tax: the tick is still the owner's, and the rebate stays off with it", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);

    const fixed = await correct(context, id, { mandi_tax_exempt: true });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(after.purchase_mode, "CREDIT");
    assert.equal(after.mandi_tax_exempt, true, "\"no mandi tax on this one\" is an answer a credit bill may give");
    assert.equal(num(after.mandi_tax_amount), 0, "so no tax");
    assert.equal(num(after.rebate_amount), 0, "and no tax, no rebate");
    assert.equal(num(after.net_payable), 1050, "basic + freight, exactly as the cash bill read");
    assert.equal(num(after.paid_amount), 0, "the cash still comes back");
    assert.equal(num(after.balance_amount), 1050);
    assert.equal(fixed.body.cash_returned, 1050);
    assert.equal(fixed.body.now_owed, 1050);
  });
});

test("a multi-fruit cash bill is repriced fruit by fruit, and no fruit is taken off", async () => {
  await withDatabase(async ({ db, context }) => {
    // 10 kg chikku at 100 and 5 kg mango at 200, bought together with cash: basic 2000, no tax.
    const id = await savedCashBill(context, {
      freight_charges: 0,
      paid_amount: 2000,
      items: [
        { product_id: 10, quantity: 10, purchase_rate: 100 },
        { product_id: 11, quantity: 5, purchase_rate: 200 },
      ],
    });
    assert.equal((await itemsOf(db, id)).length, 2, "one bill, two fruits");

    const fixed = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(num(after.basic_amount), 2000);
    assert.equal(num(after.mandi_tax_amount), 120, "6% of the whole bill");
    assert.equal(num(after.net_payable), 2120);
    assert.equal(num(after.paid_amount), 0);
    assert.equal(num(after.balance_amount), 2120);

    const items = await itemsOf(db, id);
    assert.equal(items.length, 2, "both fruits are still on the bill");
    assert.deepEqual(items.map((item) => item.product_id), [10, 11]);
    assert.deepEqual(items.map((item) => num(item.quantity)), [10, 5], "and neither quantity moved");
    assert.deepEqual(items.map((item) => num(item.mandi_tax_amount)), [60, 60], "each fruit carries its own tax");
    assert.deepEqual(items.map((item) => num(item.net_payable)), [1060, 1060]);
    assert.deepEqual(items.map((item) => num(item.effective_cost_per_unit)), [106, 212]);

    // A fruit taken off a bill is split onto a cancelled purchase of its own; none was.
    assert.equal(await countOf(db, "SELECT COUNT(*)::INT AS n FROM purchases"), 1, "no fruit left the bill");
    assert.equal((await lotsOf(db, id)).length, 2, "both lots are still this bill's");
  });
});

test("stock already sold is recosted: the case the owner actually has", async () => {
  await withDatabase(async ({ db, context }) => {
    // "the product has also gone": 4 of the 10 kg were sold before he noticed the mode was wrong.
    const id = await savedCashBill(context);
    const lot = (await lotsOf(db, id))[0];
    assert.equal(num(lot.effective_cost_per_unit), 105, "the cash bill's landed cost: 1050 over 10 kg");

    const sale = await callHandler(server.createSaleHandler, {
      context,
      body: {
        branch_id: 1,
        invoice_discount: 0,
        items: [{ product_id: 10, inventory_batch_id: lot.id, quantity: 4, rate: 150, discount_amount: 0 }],
        payments: [{ mode: "CASH", amount: 600 }],
      },
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));

    const soldBefore = (await db.query(
      "SELECT * FROM sale_batch_allocations WHERE inventory_batch_id = $1 ORDER BY id", [lot.id]
    )).rows;
    assert.equal(soldBefore.length, 1, "4 kg went out of this lot");
    assert.equal(num(soldBefore[0].quantity), 4);
    assert.equal(num(soldBefore[0].purchase_rate), 105, "costed at the cash bill's landed cost");
    assert.equal(num(soldBefore[0].cost_amount), 420);

    const fixed = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    // The mandi tax moves the landed cost from 105 to 111 (1110 over 10 kg), so what has already
    // been sold has to be recosted -- otherwise every kilo of chikku sold that morning keeps
    // reporting a profit 6 rupees a kilo too high, for ever.
    const lotAfter = (await lotsOf(db, id))[0];
    assert.equal(num(lotAfter.effective_cost_per_unit), 111);
    assert.equal(num(lotAfter.remaining_qty), 6, "the sold quantity is untouched by the correction");

    const soldAfter = (await db.query(
      "SELECT * FROM sale_batch_allocations WHERE inventory_batch_id = $1 ORDER BY id", [lot.id]
    )).rows;
    assert.equal(soldAfter.length, 1);
    assert.equal(num(soldAfter[0].quantity), 4, "nothing about the sale itself changed");
    assert.equal(num(soldAfter[0].purchase_rate), 111, "the allocation is restated to the new landed cost");
    assert.equal(num(soldAfter[0].cost_amount), 444, "4 kg at 111");

    // And `recalculateSalesForBatch` carried that into the sale, so the P&L agrees with the lot.
    const saleItem = (await db.query(
      "SELECT si.cost_amount FROM sale_items si JOIN sale_batch_allocations sba ON sba.sale_item_id = si.id WHERE sba.inventory_batch_id = $1",
      [lot.id]
    )).rows[0];
    assert.equal(num(saleItem.cost_amount), 444, "the sale line's cost was recalculated, not left behind");
  });
});

test("the bill can be re-pointed at the real mandi firm", async () => {
  await withDatabase(async ({ db, context }) => {
    // The cash bill was filed under the shop's own cash-purchase account, as cash bills are.
    const id = await savedCashBill(context, { supplier_id: 77 });
    assert.equal((await bill(db, id)).supplier_id, 77);

    const fixed = await correct(context, id, { supplier_id: 40, mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(after.supplier_id, 40, "it now stands under the firm the goods came from");
    assert.equal(after.supplier_name, "Mandi Traders");
    assert.equal(num(after.balance_amount), 1110, "and that firm is the one owed");
    assert.equal((await lotsOf(db, id))[0].supplier_id, 40, "the lot follows the bill");
    assert.equal(fixed.body.supplier_id, 40);
    assert.equal(fixed.body.supplier_name, "Mandi Traders");
  });
});

test("a correction that leaves the bill owing the shop's own cash account is refused by name", async () => {
  await withDatabase(async ({ db, context }) => {
    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 77 WHERE id = 1");
    const id = await savedCashBill(context, { supplier_id: 77 });

    const refused = await correct(context, id, { supplier_id: 77, mandi_tax_exempt: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_MODE_SWITCH_SUPPLIER_IS_CASH_ACCOUNT");
    assert.match(refused.body.message, /Settings, Business Rules/);
    assert.match(refused.body.message, /Supplier account for cash purchases/);
    assert.match(refused.body.message, /mandi firm/);

    // Nothing changed: the bill is still the cash purchase it was.
    const after = await bill(db, id);
    assert.equal(after.purchase_mode, "CASH");
    assert.equal(num(after.paid_amount), 1050, "and the cash has not been handed back");

    // Naming the mandi firm instead is accepted on the same bill.
    const fixed = await correct(context, id, { supplier_id: 40, mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
    assert.equal((await bill(db, id)).supplier_id, 40);
  });
});

test("a part-paid correction: something was paid, the rest is owed to the firm", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);

    // He paid 500 of it at the gate after all, and the mandi firm carries the rest.
    const fixed = await correct(context, id, { mandi_tax_exempt: false, paid_amount: 500, payment_mode: "CASH" });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(after.purchase_mode, "CREDIT");
    assert.equal(after.purchase_type, "CASH", "something was paid, so the payment side says so");
    assert.equal(after.payment_mode, "CASH");
    assert.equal(num(after.paid_amount), 500);
    assert.equal(num(after.net_payable), 1110, "paying part of it earns no rebate");
    assert.equal(num(after.balance_amount), 610);
    assert.equal(after.payment_status, "PARTIAL");
    assert.equal(fixed.body.cash_returned, 550, "1050 went out, 500 stayed out");
    assert.equal(fixed.body.now_owed, 610);
  });
});

// -------------------------------------------------------------------------------------------
// What the route refuses
// -------------------------------------------------------------------------------------------

test("CREDIT -> CASH is not offered, and is refused by name", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, cashBill({
      purchase_mode: "CREDIT", purchase_type: "CREDIT", payment_mode: null, paid_amount: 0, payment_date: null,
    }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    const refused = await correct(context, id, { purchase_mode: "CASH" });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_MODE_SWITCH_UNSUPPORTED");
    assert.match(refused.body.message, /On credit \(mandi\)/, "the control as the screen labels it");
    assert.match(refused.body.message, /Edit bill/, "and where a credit bill is corrected instead");

    // A request that names no mode at all is not taken as asking for the one this route makes.
    const silent = await correct(context, id, { purchase_mode: undefined });
    assert.equal(silent.status, 400, JSON.stringify(silent.body));
    assert.equal(silent.body.code, "PURCHASE_MODE_SWITCH_UNSUPPORTED");
    const rubbish = await correct(context, id, { purchase_mode: "MANDI" });
    assert.equal(rubbish.body.code, "PURCHASE_MODE_SWITCH_UNSUPPORTED");

    assert.equal((await bill(db, id)).purchase_mode, "CREDIT", "nothing was changed by any of them");
  });
});

test("a bill that already reads as credit is refused by name, not quietly repriced", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, cashBill({
      purchase_mode: "CREDIT", purchase_type: "CREDIT", payment_mode: null, paid_amount: 0, payment_date: null,
    }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;
    const before = await bill(db, id);

    const refused = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_MODE_ALREADY_CREDIT");
    assert.match(refused.body.message, /On credit \(mandi\)/);
    assert.match(refused.body.message, /Edit bill/);

    const after = await bill(db, id);
    assert.equal(num(after.net_payable), num(before.net_payable), "the bill was not repriced behind a refusal");
    assert.equal(after.edited_at, before.edited_at);
  });
});

test("a pending arrival is refused by name: no cash has gone out yet", async () => {
  await withDatabase(async ({ db, context }) => {
    const arrival = await save(context, cashBill({
      purchase_bill_status: "BILL_PENDING",
      purchase_mode: "CREDIT",
      purchase_type: "CREDIT",
      payment_mode: null,
      paid_amount: 0,
      payment_date: null,
      items: [{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 140 }],
    }));
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const id = arrival.body.purchase_id;

    const refused = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_MODE_SWITCH_BILL_PENDING");
    assert.match(refused.body.message, /Complete bill/, "the screen that does have something to do");
    assert.equal((await bill(db, id)).purchase_bill_status, "BILL_PENDING", "and it was not quietly completed");
  });
});

test("a payment recorded in Accounts still refuses the correction, and the bill's own cash does not", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);
    // The bill's own `paid_amount` of 1050 is not a payment against the bill: it is the cash that
    // left with the goods, and the correction above takes it back. A row in Accounts is different.
    await db.query(
      `INSERT INTO supplier_payments (supplier_id, purchase_id, payment_date, payment_amount, payment_mode, branch_id)
       VALUES (40, $1, '2026-12-29', 200, 'CASH', 1)`,
      [id]
    );

    const refused = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_HAS_BILL_PAYMENTS");
    assert.match(refused.body.message, /Accounts/);
    assert.equal((await bill(db, id)).purchase_mode, "CASH", "nothing was changed");
  });
});

test("a shop with no mandi tax rate is refused with its own sentence, never a 500", async () => {
  await withDatabase(async ({ db, context }) => {
    // Switching to credit makes the rule lookup live again: a cash bill never needed one.
    const id = await savedCashBill(context);
    await db.query("DELETE FROM mandi_tax_rules");

    const refused = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(
      refused.body.message,
      "This shop has no mandi tax rate set for local fruit, so the bill cannot be priced. Add it in Settings, Mandi Tax.",
    );
    assert.equal((await bill(db, id)).purchase_mode, "CASH", "and nothing was changed");

    // With the tick on, the bill charges no tax either way, so it is not refused over a rate that
    // would have been multiplied by nothing.
    const exempt = await correct(context, id, { mandi_tax_exempt: true });
    assert.equal(exempt.status, 200, JSON.stringify(exempt.body));
  });
});

test("a month closed in Accounts refuses the correction as a refusal, and changes nothing", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);
    // The entry is posted at the bill's own date, so December has to be open to restate it.
    const closed = await db.query(
      "UPDATE accounting_periods SET status = 'CLOSED' WHERE period_code = '2026-12' RETURNING id"
    );
    assert.equal(closed.rows.length, 1, "the bill's own month is the one being closed");

    const refused = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "LEDGER_PERIOD_NOT_OPEN");
    assert.match(refused.body.message, /closed in Accounts/);
    assert.match(refused.body.message, /Nothing has been changed/);

    const after = await bill(db, id);
    assert.equal(after.purchase_mode, "CASH", "the bill is untouched");
    assert.equal(num(after.paid_amount), 1050, "and the cash was not handed back by a failed posting");
  });
});

test("an edit reason is required, as on every other purchase correction", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context);
    const refused = await correct(context, id, { reason: "   " });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.message, "Edit reason is required");
    assert.equal((await bill(db, id)).purchase_mode, "CASH");
  });
});

// -------------------------------------------------------------------------------------------
// The goods are the bill's own, never the request's
// -------------------------------------------------------------------------------------------

test("items, quantities and `remove` sent by a client are ignored: the lines come from the bill", async () => {
  await withDatabase(async ({ db, context }) => {
    const id = await savedCashBill(context, {
      freight_charges: 0,
      paid_amount: 2000,
      items: [
        { product_id: 10, quantity: 10, purchase_rate: 100 },
        { product_id: 11, quantity: 5, purchase_rate: 200 },
      ],
    });
    const stored = await itemsOf(db, id);

    // A screen that had gone stale, or a hand-built request: a changed quantity, a changed rate, a
    // fruit asked to be taken off. A mode correction changes none of those, so none of them is read.
    const fixed = await correct(context, id, {
      mandi_tax_exempt: false,
      quantity: 999,
      purchase_rate: 999,
      product_id: 11,
      items: [{ purchase_item_id: stored[0].id, purchase_rate: 999, quantity: 999, remove: true }],
      remove: true,
      quality_grade: "LIGHT",
      sell_separately: true,
    });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await itemsOf(db, id);
    assert.equal(after.length, 2, "both fruits are still on the bill");
    assert.deepEqual(after.map((item) => num(item.quantity)), [10, 5], "the quantities are the bill's own");
    assert.deepEqual(after.map((item) => num(item.purchase_rate)), [100, 200], "and so are the rates");
    assert.equal(num((await bill(db, id)).basic_amount), 2000);
    const lots = await lotsOf(db, id);
    assert.deepEqual(lots.map((row) => num(row.purchase_qty)), [10, 5]);
    assert.ok(lots.every((row) => row.quality_grade !== "LIGHT"), "a mode correction does not regrade a lot");
    assert.ok(lots.every((row) => row.sell_separately !== true), "nor set a lot aside from the pile");
  });
});

test("the bill's crate lines survive the correction, and its charges are not counted twice", async () => {
  await withDatabase(async ({ db, context }) => {
    await db.query(
      `INSERT INTO charge_types (id, charge_name, charge_code, basis, measure_unit, flat_rate, active, company_id)
       VALUES (5, 'Crates', 'CRATE', 'FLAT', 'CRATE', 20, TRUE, 1)`
    );
    const id = await savedCashBill(context, {
      paid_amount: 1090,
      purchase_charges: [{ charge_type_id: 5, quantity: 2 }],
    });
    const before = await bill(db, id);
    assert.equal(num(before.other_charges), 40, "two crates at 20");
    const chargeRows = (await db.query("SELECT * FROM purchase_charges WHERE purchase_id = $1", [id])).rows;
    assert.equal(chargeRows.length, 1, "and the bill carries the line that says so");

    const fixed = await correct(context, id, { mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const after = await bill(db, id);
    assert.equal(num(after.other_charges), 40, "the charges were neither lost nor counted twice");
    assert.equal(num(after.gross_amount), 1150, "basic 1000 + tax 60 + freight 50 + crates 40");
    const keptRows = (await db.query("SELECT * FROM purchase_charges WHERE purchase_id = $1", [id])).rows;
    assert.equal(keptRows.length, 1, "the crate line is still on the bill");
    assert.equal(num(keptRows[0].amount), 40);
    assert.equal(keptRows[0].charge_name, "Crates");
  });
});

// -------------------------------------------------------------------------------------------
// How the route is built
// -------------------------------------------------------------------------------------------

test("the correction goes through the writer that restates sold stock, and mounts where edits mount", () => {
  const start = SOURCE.indexOf("const changePurchaseModeHandler = async");
  assert.ok(start > 0, "the handler is gone");
  const handler = SOURCE.slice(start, SOURCE.indexOf("\n};\n", start));

  // The reason this route exists rather than reusing the single-fruit edit.
  assert.match(handler, /rewritePurchaseBillLines\(client, \{/);
  assert.doesNotMatch(handler, /updatePurchaseHandler/);
  assert.match(handler, /mode: "edit"/);
  // Owner/Admin, the same load and the same catch-all as the neighbouring purchase corrections.
  assert.match(handler, /requireRateManager\(req\.auth\.userId, client\)/);
  assert.match(handler, /loadPurchaseForChange\(client, req, purchaseId, "edit"\)/);
  assert.match(handler, /postPurchaseBillRestated\(client, \{/);
  assert.match(handler, /let committed = false;/);
  assert.match(handler, /purchaseWriteFailureMessage\("update", committed\)/);
  // No second cash entry, and no day-join.
  assert.doesNotMatch(handler, /INSERT INTO supplier_payments/);
  assert.doesNotMatch(handler, /joinSupplierDayBills/);
  // The rebate goes back to automatic, or "now with mandi tax" can 400 on a typed one.
  assert.match(handler, /manual_rebate_amount: "",/);
  // And a writer never reaches for the rebate decision itself (`purchaseBillJoin.test.js`).
  assert.doesNotMatch(handler, /decidePurchaseBillRebate/);

  assert.match(
    SOURCE,
    /app\.put\("\/api\/v3\/purchases\/:id\/purchase-mode", rateLimitSyncRequest, v3WriteAdapter\(changePurchaseModeHandler\)\);/,
    "the route is mounted on the v3 write path, behind the same rate limit as the other purchase writes",
  );
});

test("the refusals are the screen's words, with a code the app can match on", () => {
  const start = SOURCE.indexOf("const changePurchaseModeHandler = async");
  const handler = SOURCE.slice(start, SOURCE.indexOf("\n};\n", start));
  for (const code of [
    "PURCHASE_MODE_SWITCH_UNSUPPORTED",
    "PURCHASE_MODE_ALREADY_CREDIT",
    "PURCHASE_MODE_SWITCH_SUPPLIER_IS_CASH_ACCOUNT",
    "PURCHASE_MODE_SWITCH_BILL_PENDING",
  ]) {
    assert.match(handler, new RegExp(`code: "${code}"`), code);
  }
  // Never "₹0 came back": a figure that could not be read is null, not zero.
  assert.match(handler, /Number\.isFinite\(amount\) \? roundCurrency\(amount\) : null/);
});
