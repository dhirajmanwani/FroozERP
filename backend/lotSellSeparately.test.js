"use strict";

/**
 * "Alag bechna hai": the one lot that is not in the mixed pile.
 *
 * 25 Dec 2026. Fruit is sold loose and old and new crates are tipped into one pile on purpose, so
 * the old stock goes -- "vrna purana wala maal log lenge hi nhi. Toh usme mix toh krna hi pdhega."
 * Nobody at the counter can know which lot a kilo came from, so POS stopped asking: a tap bills the
 * fruit, the stock comes off the oldest crates first and spills into the next, and the pile sells at
 * one rate. This mark is the owner's exception -- a crate kept aside and sold at its own price.
 *
 * What is pinned here:
 *
 *   - the column is declared in **both** startup paths and carried by a *registered* cloud
 *     migration, because a column declared only in `initializeDatabase()` reaches the hosted
 *     database never;
 *   - NOT NULL DEFAULT FALSE, with no backfill: FALSE is what every existing crate actually is,
 *     since there was no mark and no screen for one, so the default records a fact;
 *   - the mark is saved by the stock-arrival and opening-stock paths, read back by the lot reads,
 *     and set or cleared on a lot already on the shelf;
 *   - an evening bill completion that mentions no mark leaves it alone -- the `mandi_tax_exempt`
 *     and `quality_grade` failure in a third costume, because pricing a credit bill rewrites the
 *     lot's whole row and the pricing screens never mention the mark;
 *   - a value this server cannot read is refused by name, never read as "in the pile";
 *   - and, the part a cashier would actually feel: a line with **no lot** cannot touch a marked
 *     lot -- not in what it allocates, and not in the "Available quantity" a refusal quotes -- while
 *     a line that **names** a lot sells it exactly as before.
 *
 * The rate the pile bills at lives in `backend/looseSaleRate.js`, and the cases at the bottom of
 * this file are what pins it. The owner may change which lot's rate wins; changing it means editing
 * that one function and those cases.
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

const { normalizeSellSeparately, readSellSeparately, sellSeparatelySent } = require("./lotSellSeparately");
const { looseLineSellingRate } = require("./looseSaleRate");
const { migrationFiles } = require("../scripts/run-cloud-migrations.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const MIGRATION_FILE = "backend/migrations/cloud/052_lot_sell_separately.sql";
const MIGRATION = fs.readFileSync(path.join(__dirname, "..", MIGRATION_FILE), "utf8");

/* ------------------------------------------------------------------ *
 * Reading the mark                                                     *
 * ------------------------------------------------------------------ */

test("a tick is a tick in every shape an app sends one", () => {
  for (const yes of [true, 1, "true", "TRUE", "  true  ", "1", "yes", "on"]) {
    assert.equal(normalizeSellSeparately(yes), true, `${JSON.stringify(yes)} is a tick`);
  }
  for (const no of [false, 0, "false", "FALSE", "0", "no", "off"]) {
    assert.equal(normalizeSellSeparately(no), false, `${JSON.stringify(no)} is not a tick`);
  }
});

test("blank is a lot in the pile, and the string \"false\" is never a tick", () => {
  // The column cannot hold "unset", and an empty checkbox is an unticked checkbox.
  for (const blank of [null, undefined, "", "   "]) {
    assert.equal(normalizeSellSeparately(blank), false);
  }
  // The whole reason this is not `Boolean(value)`: that reads the word for "no" as yes and takes a
  // lot out of the pile because an app sent the opposite of what it meant.
  assert.equal(normalizeSellSeparately("false"), false);
  assert.equal(normalizeSellSeparately("0"), false);
});

test("anything that is not an answer is refused, never read as \"in the pile\"", () => {
  for (const wrong of ["maybe", "alag", 2, -1, "2", {}, []]) {
    assert.equal(normalizeSellSeparately(wrong), undefined, `${JSON.stringify(wrong)} is not an answer`);
  }
  const refused = readSellSeparately("maybe");
  assert.equal(refused.error.code, "LOT_SELL_SEPARATELY_INVALID");
  assert.equal(refused.error.field, "sell_separately");
  assert.deepEqual(refused.error.allowed, [true, false]);
  assert.match(refused.error.message, /sell_separately/);
  assert.match(refused.error.message, /true or false/);
  // Reading it as false would put a kept-aside crate back into the pile, where the next loose line
  // sells it at the pile's rate and nobody finds out until the crate is gone.
  assert.equal(readSellSeparately(true).value, true);
  assert.equal(readSellSeparately(true).error, null);
  assert.equal(readSellSeparately(undefined).value, false);
  assert.equal(readSellSeparately(undefined).error, null);
});

test("an absent key is not an untick", () => {
  assert.equal(sellSeparatelySent(undefined), false);
  assert.equal(sellSeparatelySent(""), true);
  assert.equal(sellSeparatelySent(null), true);
  assert.equal(sellSeparatelySent(false), true);
  assert.equal(sellSeparatelySent(true), true);
});

/* ------------------------------------------------------------------ *
 * The column: both startup paths, and a registered cloud migration     *
 * ------------------------------------------------------------------ */

const STATEMENT =
  "ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS sell_separately BOOLEAN NOT NULL DEFAULT FALSE;";
const INITIALIZE_DATABASE_AT = SOURCE.indexOf("const initializeDatabase = async () =>");
const ENSURE_PRODUCT_ENTRY_AT = SOURCE.indexOf("const ensureProductEntrySchema = async (");

test("both startup schema paths declare the column, in the same words", () => {
  // Both, because `initializeDatabase` and `ensureProductEntrySchema` each run
  // `CREATE TABLE IF NOT EXISTS inventory_batches`: whichever runs first defines the table and the
  // other's ALTERs carry the rest, so declaring it in one path leaves the outcome depending on call
  // order. `schemaLocationScope`/`lotQualityGrade` assert the same shape for their columns.
  assert.ok(INITIALIZE_DATABASE_AT > 0, "initializeDatabase must be findable");
  assert.ok(ENSURE_PRODUCT_ENTRY_AT > INITIALIZE_DATABASE_AT, "ensureProductEntrySchema follows it");
  const occurrences = [];
  for (let at = SOURCE.indexOf(STATEMENT); at !== -1; at = SOURCE.indexOf(STATEMENT, at + 1)) {
    occurrences.push(at);
  }
  assert.equal(
    occurrences.filter((at) => at > INITIALIZE_DATABASE_AT && at < ENSURE_PRODUCT_ENTRY_AT).length,
    1,
    "initializeDatabase declares it exactly once",
  );
  assert.equal(
    occurrences.filter((at) => at > ENSURE_PRODUCT_ENTRY_AT).length,
    1,
    "ensureProductEntrySchema declares it exactly once",
  );
});

test("the cloud migration exists, is registered, and says the same thing", () => {
  // The startup bootstrap is hard-off on a hosted deployment, so without a *registered* migration
  // the column exists on every counter and on the cloud never. Writing the file is not registering
  // it: 011 was committed and left out of the runner, and nothing errored.
  assert.ok(migrationFiles.includes(MIGRATION_FILE), "050 must be named in run-cloud-migrations.js");
  // After the migrations it was written against -- the runner applies them in this order. It was
  // "and last" until 053 (purchase_mode, 27 Dec 2026) was appended behind it; being last is a fact
  // about whatever shipped most recently, not about this column, so what is checked is the order.
  assert.ok(
    migrationFiles.indexOf(MIGRATION_FILE) > migrationFiles.indexOf("backend/migrations/cloud/051_lot_quality_grade.sql"),
    "and after 049 and 051",
  );
  assert.ok(MIGRATION.includes(STATEMENT), "the migration runs exactly the startup statement");
  assert.match(MIGRATION, /ADD COLUMN IF NOT EXISTS/, "idempotent: the runner replays the whole list");
  const sql = MIGRATION.replace(/^\s*--.*$/gm, "").trim();
  assert.match(sql, /NOT NULL/i, "NOT NULL: there is no third answer to keep legible");
  assert.match(sql, /DEFAULT FALSE/i, "and FALSE, which is what every existing crate already is");
  // No backfill. The default *is* the backfill; an UPDATE here would be the app deciding which
  // crates the owner had set aside, which is the one thing it cannot know.
  assert.doesNotMatch(sql, /\bUPDATE\b/i);
  assert.equal(sql.split(";").filter((part) => part.trim()).length, 1, "one statement, and that is all");
});

test("the mark is not claimed to have been on the hosted database already", () => {
  // A baseline entry exempts a column from needing the migration above -- which is the exemption
  // that caused the three outages the baseline exists to prevent. This column was written three
  // months after the one day (2026-09-21) the baseline measured.
  const baseline = require("./cloudSchemaBaseline");
  assert.ok(!baseline.columns.includes("inventory_batches.sell_separately"));
  assert.ok(!Object.prototype.hasOwnProperty.call(baseline.excused, "inventory_batches.sell_separately"));
});

/* ------------------------------------------------------------------ *
 * Running it: the real schema, the real handlers                       *
 * ------------------------------------------------------------------ */

/** The SQL `initializeDatabase()` runs, then every cloud migration, as the runner applies them. */
const bootstrapStatements = () => {
  const opener = "await pool.query(`";
  const start = SOURCE.indexOf(opener, SOURCE.indexOf("const initializeDatabase = async")) + opener.length;
  const end = SOURCE.indexOf("`);", start);
  const sql = SOURCE.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
  return [sql, ...migrationFiles.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))];
};
const BOOTSTRAP = bootstrapStatements();

const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (40, 'Mandi Traders', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150);
`;

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  for (const statement of BOOTSTRAP) await db.exec(statement);
  await db.exec(SEED);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    // `ensureProductEntrySchemaOnce()` hands the pool one multi-statement DDL script, and a prepared
    // statement cannot take more than one command -- so a script goes through exec(), as
    // lotQualityGrade.test.js and productCode.test.js do it.
    if ((!values || values.length === 0) && /;\s*\S/.test(sql)) {
      const results = await db.exec(sql);
      const last = results[results.length - 1] || { rows: [] };
      const rows = last.rows || [];
      return { ...last, rows, rowCount: last.affectedRows ?? rows.length };
    }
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
      query,
      context: {
        company_id: 1,
        branch_id: 1,
        operational_location_id: location.id,
        device_id: "FZDEV-SELL-SEPARATELY",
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

const call = async (handler, { body = {}, params = {}, context = null, role = "Owner" }) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await handler({
    auth: { userId: 1, branchId: 1, companyId: 1, role },
    body: { idempotency_key: `sell-separately-test-${operationCounter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** 10 kg Apple at 100 on credit. `line` goes on its one fruit, `extra` on the bill. */
const purchase = (line = {}, extra = {}) => ({
  branch_id: 1,
  supplier_id: 40,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-12-25",
  freight_charges: 0,
  labour_charges: 0,
  other_charges: 0,
  paid_amount: 0,
  payment_date: null,
  purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100, lot_name: "Crate 1", ...line }],
  ...extra,
});

const lotsOf = async (db) => (await db.query(
  "SELECT id, lot_name, sell_separately, quality_grade FROM inventory_batches ORDER BY id"
)).rows;

test("every lot that already exists reads as in the pile", async () => {
  // The claim the NOT NULL DEFAULT FALSE makes about three thousand crates nobody ever marked. A
  // row written by a path that knows nothing of the mark must still answer the question.
  await withDatabase(async ({ db }) => {
    await db.exec(`
      INSERT INTO inventory_batches (product_id, batch_no, purchase_qty, remaining_qty, purchase_rate, branch_id)
      VALUES (10, 'LEGACY-1', 10, 10, 90, 1);
    `);
    const lots = await lotsOf(db);
    assert.equal(lots.length, 1);
    assert.equal(lots[0].sell_separately, false, "not NULL, and not kept aside");
  });
});

test("a stock arrival stores the mark it was given, in any shape it was sent", async () => {
  for (const sent of [true, "true", 1, "yes"]) {
    await withDatabase(async ({ db, context }) => {
      const saved = await call(server.createPurchaseBillHandler, {
        body: purchase({ sell_separately: sent }),
        context,
      });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      assert.equal((await lotsOf(db))[0].sell_separately, true, `${JSON.stringify(sent)} marks the lot`);
    });
  }
});

test("an arrival that says nothing about the mark leaves the lot in the pile", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, { body: purchase(), context });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await lotsOf(db))[0].sell_separately, false);
  });
});

test("a mark that is not an answer is refused, and nothing is saved", async () => {
  await withDatabase(async ({ db, context }) => {
    const refused = await call(server.createPurchaseBillHandler, {
      body: purchase({ sell_separately: "maybe" }),
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, /sell_separately/);
    assert.match(refused.body.message, /true or false/);
    assert.deepEqual(await lotsOf(db), [], "the whole arrival was refused, not saved with it dropped");
    assert.deepEqual((await db.query("SELECT id FROM purchases")).rows, [], "and no bill either");
  });
});

test("each fruit of a multi-fruit arrival keeps its own mark", async () => {
  // One lorry can carry the crate that is kept aside and the crates that go into their piles.
  await withDatabase(async ({ db, context }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate)
      VALUES (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 200);
      UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL;
    `);
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({}, {
        items: [
          { product_id: 10, quantity: 10, purchase_rate: 100, lot_name: "Apple crate" },
          { product_id: 11, quantity: 5, purchase_rate: 180, lot_name: "Mango crate", sell_separately: true },
        ],
      }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(
      (await lotsOf(db)).map((lot) => [lot.lot_name, lot.sell_separately]),
      [["Apple crate", false], ["Mango crate", true]],
    );
  });
});

test("pricing a credit bill in the evening does not clear a mark somebody set at arrival", async () => {
  // An arrival carries no rate; the rate is typed later and that reprices the whole bill, rewriting
  // the lot's row. The completion screen mentions no mark at all. Without the "did the request name
  // the key" rule this put FALSE over a crate the owner had deliberately set aside -- and the very
  // next loose line would then have sold it at the pile's rate.
  await withDatabase(async ({ db, context }) => {
    const arrival = await call(server.createPurchaseBillHandler, {
      body: purchase({}, {
        purchase_bill_status: "BILL_PENDING",
        purchase_type: "PENDING_BILL",
        items: [{
          product_id: 10, quantity: 10, lot_name: "Crate 1",
          expected_purchase_rate: 90, temporary_sale_rate: 140, sell_separately: true,
        }],
      }),
      context,
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const purchaseId = arrival.body.purchase_id || arrival.body.purchase?.id;
    assert.ok(purchaseId, `the arrival was saved: ${JSON.stringify(arrival.body)}`);
    assert.equal((await lotsOf(db))[0].sell_separately, true);

    const completed = await call(server.completePurchaseBillHandler, {
      body: {
        branch_id: 1,
        supplier_id: 40,
        purchase_type: "CREDIT",
        freight_charges: 0,
        labour_charges: 0,
        other_charges: 0,
        paid_amount: 0,
        payment_date: null,
        purchase_charges: [],
        product_id: 10,
        quantity: 10,
        purchase_rate: 100,
        reason: "Rate entered in the evening",
      },
      params: { id: String(purchaseId) },
      context,
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(
      (await lotsOf(db))[0].sell_separately,
      true,
      "the evening's rate entry sent no mark, so the crate stays set aside",
    );
  });
});

test("completing a multi-fruit arrival keeps each mark, and takes a change per line", async () => {
  // `rewritePurchaseBillLines` is a different statement from the one-fruit path above. A mark kept
  // on one path and lost on the other is the kind of difference nobody notices until a crate is gone.
  await withDatabase(async ({ db, context }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate)
      VALUES (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 200);
      UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL;
    `);
    const arrival = await call(server.createPurchaseBillHandler, {
      body: purchase({}, {
        purchase_bill_status: "BILL_PENDING",
        purchase_type: "PENDING_BILL",
        items: [
          { product_id: 10, quantity: 10, lot_name: "Apple crate", expected_purchase_rate: 90, temporary_sale_rate: 140 },
          { product_id: 11, quantity: 5, lot_name: "Mango crate", expected_purchase_rate: 170, temporary_sale_rate: 240, sell_separately: true },
        ],
      }),
      context,
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const purchaseId = arrival.body.purchase_id || arrival.body.purchase?.id;
    const items = (await db.query(
      "SELECT id, product_id FROM purchase_items WHERE purchase_id = $1 ORDER BY id",
      [purchaseId],
    )).rows;
    assert.equal(items.length, 2);

    const completed = await call(server.completePurchaseBillHandler, {
      body: {
        branch_id: 1,
        supplier_id: 40,
        purchase_type: "CREDIT",
        freight_charges: 0,
        labour_charges: 0,
        other_charges: 0,
        paid_amount: 0,
        payment_date: null,
        purchase_charges: [],
        reason: "Final rates",
        items: [
          // The apples are taken out of the pile on the line; the mangoes' mark is not mentioned.
          { purchase_item_id: items[0].id, quantity: 10, purchase_rate: 100, sell_separately: true },
          { purchase_item_id: items[1].id, quantity: 5, purchase_rate: 180 },
        ],
      },
      params: { id: String(purchaseId) },
      context,
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.deepEqual(
      (await lotsOf(db)).map((lot) => [lot.lot_name, lot.sell_separately]),
      [["Apple crate", true], ["Mango crate", true]],
      "the line that sent a mark was obeyed; the line that said nothing kept its own",
    );
  });
});

test("a lot already on the shelf is marked and unmarked without being asked for its cost again", async () => {
  // The owner's real moment: mid-morning, a crate is set aside; later it goes back into the pile.
  // The opening-stock branch of this handler refuses a request with no cost rate and takes the notes
  // from the body, so a mark-only request needs the marks-only branch or it comes back as "Enter
  // valid lot details and cost rate".
  await withDatabase(async ({ db, context }) => {
    const added = await call(server.addOpeningStockLotsForProduct, {
      body: {
        opening_stock_lots: [{
          quantity: 8, purchase_rate: 80, sale_rate: 120,
          lot_name: "Opening crate", quality_grade: "GOOD", remarks: "Counted by Dhiraj",
        }],
      },
      params: { id: "10", productId: "10" },
      context,
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const lot = (await lotsOf(db))[0];
    assert.equal(lot.sell_separately, false);

    const marked = await call(server.updateInventoryLotHandler, {
      body: { sell_separately: true, reason: "Keeping this crate aside" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    const after = (await db.query(
      "SELECT sell_separately, quality_grade, remarks, purchase_qty, purchase_rate, lot_name FROM inventory_batches WHERE id = $1",
      [lot.id],
    )).rows[0];
    assert.equal(after.sell_separately, true);
    assert.equal(after.quality_grade, "GOOD", "the grade is not collateral damage");
    assert.equal(after.remarks, "Counted by Dhiraj", "nor the notes");
    assert.equal(Number(after.purchase_qty), 8, "nor the quantity");
    assert.equal(Number(after.purchase_rate), 80, "nor the cost");
    assert.equal(after.lot_name, "Opening crate");

    const unmarked = await call(server.updateInventoryLotHandler, {
      body: { sell_separately: false, reason: "Back into the pile" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(unmarked.status, 200, JSON.stringify(unmarked.body));
    assert.equal((await lotsOf(db))[0].sell_separately, false, "the mark is not a one-way door");
    assert.equal(
      (await db.query("SELECT quality_grade FROM inventory_batches WHERE id = $1", [lot.id])).rows[0].quality_grade,
      "GOOD",
      "and unmarking still does not blank the grade",
    );
  });
});

test("marking a lot does not clear its grade, and regrading does not unmark it", async () => {
  // Both marks go through one branch now, so each must be written only when the request named it.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "LIGHT", sell_separately: true }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];
    assert.deepEqual([lot.quality_grade, lot.sell_separately], ["LIGHT", true]);

    const regraded = await call(server.updateInventoryLotHandler, {
      body: { quality_grade: "FAIR", reason: "Looked again" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(regraded.status, 200, JSON.stringify(regraded.body));
    const after = (await lotsOf(db))[0];
    assert.equal(after.quality_grade, "FAIR");
    assert.equal(after.sell_separately, true, "a screen that shows only quality cannot tip the crate back");
  });
});

test("a lot from a purchase bill is marked on the lot, not sent back to the bill", async () => {
  // Like the quality and unlike `lot_size`: whether a crate is kept aside is a decision about
  // selling it, not a figure the supplier billed, so `billOwnedLotRefusal` has nothing to say.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, { body: purchase(), context });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];

    const marked = await call(server.updateInventoryLotHandler, {
      body: { sell_separately: "true", reason: "Sold apart at its own rate" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    assert.equal((await lotsOf(db))[0].sell_separately, true);
    assert.equal(
      (await db.query("SELECT purchase_id FROM inventory_batches WHERE id = $1", [lot.id])).rows[0].purchase_id !== null,
      true,
      "and this was a lot from a purchase bill, which is the case that matters",
    );
  });
});

test("marking refuses a value that is not an answer, and changes nothing", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ sell_separately: true }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];

    const refused = await call(server.updateInventoryLotHandler, {
      body: { sell_separately: "sometimes", reason: "Typo" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "LOT_SELL_SEPARATELY_INVALID");
    assert.equal(refused.body.field, "sell_separately");
    assert.deepEqual(refused.body.allowed, [true, false]);
    assert.equal((await lotsOf(db))[0].sell_separately, true, "the stored mark is untouched");
  });
});

test("opening stock takes the mark too, and refuses one that is not an answer", async () => {
  await withDatabase(async ({ db, context }) => {
    const added = await call(server.addOpeningStockLotsForProduct, {
      body: {
        opening_stock_lots: [{
          quantity: 8, purchase_rate: 80, sale_rate: 120, lot_name: "Opening crate", sell_separately: "yes",
        }],
      },
      params: { id: "10", productId: "10" },
      context,
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await lotsOf(db))[0].sell_separately, true);
  });

  await withDatabase(async ({ db, context }) => {
    const refused = await call(server.addOpeningStockLotsForProduct, {
      body: {
        opening_stock_lots: [{
          quantity: 8, purchase_rate: 80, sale_rate: 120, lot_name: "Opening crate", sell_separately: "later",
        }],
      },
      params: { id: "10", productId: "10" },
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, /sell_separately/);
    assert.deepEqual(await lotsOf(db), []);
  });
});

/* ------------------------------------------------------------------ *
 * Reading it back                                                      *
 * ------------------------------------------------------------------ */

test("the stock screens' lot read returns the mark", () => {
  // `stockInventorySelectSql` is the select behind GET /inventory, GET /products/:id/lots and the
  // stock summary, so naming the column once covers all three -- and those screens are where the
  // mark is set, so they must read back what is stored rather than what was last sent.
  const start = SOURCE.indexOf("const stockInventorySelectSql = `");
  const end = SOURCE.indexOf("`;", start);
  assert.ok(start > 0 && end > start, "the select must be findable");
  const sql = SOURCE.slice(start, end);
  assert.match(sql, /ib\.sell_separately,/);
  assert.match(sql, /ib\.quality_grade,/, "beside the grade it is read with");
});

test("GET /inventory serves that select, so it returns the mark too", async () => {
  await withDatabase(async ({ query, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ sell_separately: true }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const opener = "const stockInventorySelectSql = `";
    const start = SOURCE.indexOf(opener);
    const sql = SOURCE.slice(start + opener.length, SOURCE.indexOf("`;", start));
    const rows = (await query(`${sql} WHERE ib.branch_id = $1`, [1])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sell_separately, true);
    assert.equal(rows[0].lot_name, "Crate 1", "and the rest of the row is unchanged");
  });
});

test("the mark travels on the inventory_lot change every counter pulls", async () => {
  // Worth running rather than reading: the device skips a marked lot in its own offline allocation,
  // so a device that could not see the mark would take stock the cloud will not, and the next pull
  // would bring the wrong shelf down.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ sell_separately: true }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const changes = (await db.query(
      `SELECT payload FROM sync_change_log WHERE entity_type = 'inventory_lot' ORDER BY change_id`
    )).rows;
    assert.ok(changes.length > 0, "the arrival published an inventory_lot change");
    assert.equal(changes[changes.length - 1].payload.sell_separately, true, "and it carries the mark");
  });
});

/* ------------------------------------------------------------------ *
 * The pile: what a line with no lot may take, and at what rate          *
 * ------------------------------------------------------------------ *
 *
 * `buildSalePayload`'s lot query runs against a real Postgres, as saleLotScope.test.js runs it: a
 * regex over SQL cannot tell whether a predicate actually excludes a row. Everything else the
 * function asks goes to a scripted responder.
 */

const PRODUCT_ID = 10;
const OLD_LOT = 1;
const NEW_LOT = 2;
const ASIDE_LOT = 3;

/**
 * Three lots of one fruit: 6 kg bought on the 20th at 100/kg, 6 kg bought on the 24th at 120/kg,
 * and 20 kg set aside at 400/kg. `lots` overrides any of their columns.
 */
const withSaleDatabase = async (lots, run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE inventory_batches (
        id INTEGER PRIMARY KEY, product_id INTEGER, branch_id INTEGER, company_id INTEGER,
        operational_location_id INTEGER, remaining_qty NUMERIC(14,3),
        effective_cost_per_unit NUMERIC(14,2), purchase_rate NUMERIC(14,2),
        purchase_bill_status TEXT, temporary_sale_rate NUMERIC(14,2), sell_separately BOOLEAN,
        lot_name TEXT, lot_size TEXT, batch_status TEXT, purchase_date DATE, created_at TIMESTAMP
      );
    `);
    const defaults = {
      [OLD_LOT]: { qty: 6, cost: 80, rate: 0, aside: false, name: "Old crate", date: "2026-12-20" },
      [NEW_LOT]: { qty: 6, cost: 95, rate: 0, aside: false, name: "New crate", date: "2026-12-24" },
      [ASIDE_LOT]: { qty: 20, cost: 300, rate: 400, aside: true, name: "Kept aside", date: "2026-12-22" },
    };
    for (const id of [OLD_LOT, NEW_LOT, ASIDE_LOT]) {
      const lot = { ...defaults[id], ...(lots[id] || {}) };
      await db.query(
        `INSERT INTO inventory_batches VALUES
         ($1, ${PRODUCT_ID}, 1, 1, 1, $2, $3, $3, 'BILL_COMPLETED', $4, $5, $6, '10', 'ACTIVE',
          $7::DATE, $7::DATE)`,
        [id, lot.qty, lot.cost, lot.rate, lot.aside, lot.name, lot.date],
      );
    }
    const client = {
      release: () => {},
      query: async (text, values) => {
        const sql = String(typeof text === "object" && text ? text.text : text || "");
        // Both the SELECT and the allocation's UPDATE, so what a line took is read off the table.
        if (/inventory_batches/i.test(sql)) return db.query(sql, values || []);
        if (/FROM customers WHERE id = \$1/i.test(sql)) {
          return { rows: [{ id: 5, customer_name: "Walk-in", active: true }] };
        }
        if (/FROM products WHERE id = ANY/i.test(sql)) {
          return { rows: [{ id: PRODUCT_ID, product_name: "Apple", selling_rate: "150.00", unit: "KG" }] };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    return await run(client, db);
  } finally {
    await db.close();
  }
};

/** A counter bill. `item` overrides the line; leaving `selling_rate` off bills at the default. */
const bill = (client, item = {}) => server.buildSalePayload(client, {
  items: [{ product_id: PRODUCT_ID, quantity: 1, discount_amount: 0, ...item }],
  branchId: 1,
  createdBy: 7,
  customer: { account_id: 5 },
  invoiceDiscount: 0,
  payments: null,
  allowRateOverride: false,
  companyId: 1,
  operationalLocationId: 1,
  invoiceDiscountMode: "AS_BILLED",
  billDate: "2026-12-25",
});

const stockOf = async (db, id) => Number(
  (await db.query("SELECT remaining_qty FROM inventory_batches WHERE id = $1", [id])).rows[0].remaining_qty
);

test("a line with no lot takes the oldest crates in the pile and never the one set aside", async () => {
  await withSaleDatabase({}, async (client, db) => {
    // 8 kg: more than the oldest crate holds, so it spills into the next -- and the 20 kg sitting
    // aside is not touched even though taking it would have been easier.
    const result = await bill(client, { quantity: 8 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.deepEqual(
      result.invoiceItems[0].allocations.map((a) => [a.inventoryBatchId, a.quantity]),
      [[OLD_LOT, 6], [NEW_LOT, 2]],
      "oldest first, spilling into the next",
    );
    assert.equal(await stockOf(db, OLD_LOT), 0);
    assert.equal(await stockOf(db, NEW_LOT), 4);
    assert.equal(await stockOf(db, ASIDE_LOT), 20, "the crate set aside is untouched");
  });
});

test("the refusal counts only the pile, so nobody is sent after fruit that is not theirs to sell", async () => {
  // 12 kg in the pile and 20 kg aside. Asking for 15 must be refused at 12 -- not accepted off the
  // kept-aside crate, and not refused with "Available quantity: 32", which sends a cashier to the
  // shelf after fruit that is sitting right there and is not theirs to sell on that button.
  await withSaleDatabase({}, async (client, db) => {
    const result = await bill(client, { quantity: 15 });
    assert.equal(result.error?.status, 409, JSON.stringify(result));
    assert.equal(result.error.available_stock, 12, "the pile, not the pile plus the crate aside");
    assert.match(result.error.message, /Available quantity: 12/);
    assert.equal(await stockOf(db, ASIDE_LOT), 20, "and nothing was taken from it");
    assert.equal(await stockOf(db, OLD_LOT), 6, "a refused line takes nothing at all");
  });
});

test("a line that names the kept-aside lot still sells it, at its own rate", async () => {
  // The mark takes a lot out of the pile; it does not take it off sale. This is the whole point of
  // the mark -- the lot has its own button, and that button bills by naming the lot.
  await withSaleDatabase({}, async (client, db) => {
    const result = await bill(client, { inventory_batch_id: ASIDE_LOT, quantity: 2 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.deepEqual(
      result.invoiceItems[0].allocations.map((a) => [a.inventoryBatchId, a.quantity]),
      [[ASIDE_LOT, 2]],
    );
    assert.equal(result.invoiceItems[0].sellingRate, 400, "its own rate, as a named lot always has");
    assert.equal(result.invoiceItems[0].manualRateOverride, false, "and that is not an override");
    assert.equal(await stockOf(db, ASIDE_LOT), 18);
    assert.equal(await stockOf(db, OLD_LOT), 6, "a named line takes from that lot and no other");
  });
});

test("a no-lot line spanning two crates bills the whole line at the newest crate's rate", async () => {
  // The pile sells at one rate even when the kilo came from two crates. Today that rate is the
  // newest crate's: fruit bought dearer this morning must not go out at last week's price for as
  // long as the old crates last. `backend/looseSaleRate.js` is where that is decided.
  await withSaleDatabase({
    [OLD_LOT]: { rate: 160 },
    [NEW_LOT]: { rate: 180 },
  }, async (client) => {
    const result = await bill(client, { quantity: 8 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    const line = result.invoiceItems[0];
    assert.equal(line.defaultSellingRate, 180, "the newest crate's rate, not the oldest's");
    assert.equal(line.sellingRate, 180);
    assert.equal(line.grossAmount, 1440, "8 kg at one rate, not 6 at 160 plus 2 at 180");
    assert.equal(line.allocations.length, 2, "and it really did come off two crates");
  });
});

test("the crate set aside does not price the pile it is not in", async () => {
  // The crate set aside is the newest of the three *and* the only one carrying a rate, so if the
  // rate were picked before the mark were applied it would be 400/kg -- a kilo off the pile billed
  // at the kept-aside price. The pile falls back to the product's rate instead.
  await withSaleDatabase({ [ASIDE_LOT]: { date: "2026-12-26" } }, async (client) => {
    const result = await bill(client, { quantity: 2 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.invoiceItems[0].defaultSellingRate, 150, "the product's rate, not 400");
  });
});

test("the pile falls back to the product's rate when no crate in it carries one", async () => {
  // Completing a purchase bill sets that lot's temporary_sale_rate back to 0 and moves the figure
  // onto the product, so this is the ordinary case rather than the odd one.
  await withSaleDatabase({
    [OLD_LOT]: { rate: 0 },
    [NEW_LOT]: { rate: 0 },
  }, async (client) => {
    const result = await bill(client, { quantity: 8 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.invoiceItems[0].defaultSellingRate, 150);
    assert.equal(result.invoiceItems[0].sellingRate, 150);
  });
});

test("a rate of 0 on the newest crate means it has no rate, not that the pile is free", async () => {
  await withSaleDatabase({
    [OLD_LOT]: { rate: 160 },
    [NEW_LOT]: { rate: 0 },
  }, async (client) => {
    const result = await bill(client, { quantity: 2 });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    // Deliberately the product's rate and not 160: completing a bill zeroes the lot's own rate and
    // moves it onto the product, so the product's figure is the current one and the old crate's is
    // the stale one. See the note in looseSaleRate.js.
    assert.equal(result.invoiceItems[0].defaultSellingRate, 150);
  });
});

test("the pile's rate is decided in one function, and that function is the thing to change", () => {
  // Said plainly, because the owner may change which crate's rate wins and the next person needs to
  // know where to go. These are the cases to edit with it.
  assert.equal(looseLineSellingRate([{ temporary_sale_rate: 10 }, { temporary_sale_rate: 20 }], 99), 20);
  assert.equal(looseLineSellingRate([{ temporary_sale_rate: 20 }, { temporary_sale_rate: 0 }], 99), 99);
  assert.equal(looseLineSellingRate([], 99), 99, "a fruit with no lots at all");
  assert.equal(looseLineSellingRate(null, 99), 99);
  assert.equal(looseLineSellingRate([{ temporary_sale_rate: "180.00" }], 99), 180, "numeric comes back as text");
  assert.equal(looseLineSellingRate([{ temporary_sale_rate: null }], 99), 99);

  const source = fs.readFileSync(path.join(__dirname, "looseSaleRate.js"), "utf8");
  assert.match(source, /looseLineSellingRate/, "named, so it can be found from the call site");
  // Both billing paths ask it, so there is exactly one answer whichever way a bill arrives.
  assert.equal(
    (SOURCE.match(/looseLineSellingRate\(batchesResult\.rows/g) || []).length,
    2,
    "buildSalePayload and the browser's createSaleHandler both go through it",
  );
});

test("both billing paths exclude the kept-aside lots from a no-lot line", () => {
  // The browser path has its own copy of the lot query. Asserted on the source as well as driven
  // above, because the two drifting apart would mean the same bill allocating differently depending
  // on whether it was typed in the browser or pushed from a counter.
  assert.equal(
    (SOURCE.match(/batchFilter = "AND COALESCE\(sell_separately, FALSE\) = FALSE";/g) || []).length,
    2,
    "buildSalePayload and createSaleHandler",
  );
});
