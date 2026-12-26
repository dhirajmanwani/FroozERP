"use strict";

/**
 * A lot's quality grade: stored once when the stock is taken in, correctable afterwards, shown at
 * the counter beside the rate.
 *
 * 25 Dec 2026, the owner: "har lot ka rate aur quality thdi different hoti he. Koi lot achaa hota he
 * kisi ka aur kisi ka lot thda halka aa jata he." Then: "ye app ko kese pta chalega?" -- it cannot.
 * So the grade is a human's tap, and every claim below is about keeping that tap intact rather than
 * about inferring anything.
 *
 * What is pinned here, most of it by running the real handlers against the real schema
 * (`initializeDatabase()`'s SQL and then every registered cloud migration, applied to PGlite):
 *
 *   - the column is declared in **both** startup paths and carried by a registered cloud migration,
 *     because a column declared only in `initializeDatabase()` reaches the hosted database never;
 *   - a stock arrival saved with GOOD, FAIR or LIGHT stores exactly that, uppercase, from whatever
 *     case it was sent in;
 *   - an arrival that says nothing about quality stores NULL -- not 'FAIR', not '' -- so "nobody has
 *     said" stays legible as itself;
 *   - anything else is refused with a 400 naming the field and the three values, and nothing is
 *     saved. Never coerced: a light crate sold as a good one is the failure this exists to prevent;
 *   - completing a credit bill in the evening, from a screen that mentions no quality, leaves the
 *     grade the crates were given at arrival alone. This is the `mandi_tax_exempt` failure in
 *     another costume -- the money of a bill is worked out more than once, and each repricing
 *     rewrites the lot's row;
 *   - a lot already on the shelf can be regraded, including a lot that came from a purchase bill:
 *     the quality is what the crates turned out to be, which is on no bill, so unlike `lot_size` it
 *     is not sent back to the bill to be changed there;
 *   - the grade reaches a counter both ways -- on the incremental feed (the `inventory_lot`
 *     publication trigger) and in a fresh device's reference bootstrap;
 *   - and `GET /inventory` and the lot reads behind the stock screens return it.
 *
 * The two vocabulary files are checked against each other, because the list exists twice: the
 * frontend's is an ES module and the server's is CommonJS, so neither can require the other.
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

const {
  LOT_QUALITY_CODES,
  normalizeLotQualityGrade,
  readLotQualityGrade,
  lotQualityGradeSent,
} = require("./lotQuality");
const { captureReferenceBootstrap } = require("./syncReferenceBootstrap");
const { migrationFiles } = require("../scripts/run-cloud-migrations.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const MIGRATION = fs.readFileSync(
  path.join(__dirname, "migrations/cloud/051_lot_quality_grade.sql"),
  "utf8",
);

/* ------------------------------------------------------------------ *
 * The vocabulary, and the two files that must agree about it           *
 * ------------------------------------------------------------------ */

test("the server's three codes are the frontend's three codes", () => {
  // One list, written twice because one side is ESM and the other CJS. A fourth word, a renamed
  // code or a removed one on either side fails here rather than at a counter, where the symptom
  // would be a grade that saves and then never displays -- or worse, displays as another grade.
  const frontend = fs.readFileSync(
    path.join(__dirname, "../frontend/src/local/lotQuality.js"),
    "utf8",
  );
  const declared = [...frontend.matchAll(/^\s{2}([A-Z]+):\s*"([A-Z]+)",$/gm)].map(([, key, value]) => {
    assert.equal(key, value, "a code's key and its stored value must be the same word");
    return value;
  });
  assert.deepEqual(declared, [...LOT_QUALITY_CODES]);
  assert.equal(declared.length, 3, "deliberately three");
});

test("a stored grade is read back as itself, and anything unreadable as nothing", () => {
  for (const code of LOT_QUALITY_CODES) {
    assert.equal(normalizeLotQualityGrade(code), code);
    assert.equal(normalizeLotQualityGrade(code.toLowerCase()), code, "case-insensitive in");
    assert.equal(normalizeLotQualityGrade(`  ${code}  `), code, "and trimmed");
  }
  for (const blank of [null, undefined, "", "   "]) {
    assert.equal(normalizeLotQualityGrade(blank), null, "blank is blank, never a grade");
  }
  for (const wrong of ["EXCELLENT", "A", "GOOD ENOUGH", "0", 7, "halka"]) {
    assert.equal(normalizeLotQualityGrade(wrong), undefined, `${wrong} is not one of the three`);
  }
});

test("an absent field is not a blank one", () => {
  // The whole reason a repricing does not wipe a grade. `undefined` means "this screen never
  // mentioned quality"; `""` means "somebody cleared it".
  assert.equal(lotQualityGradeSent(undefined), false);
  assert.equal(lotQualityGradeSent(""), true);
  assert.equal(lotQualityGradeSent(null), true);
  assert.equal(lotQualityGradeSent("GOOD"), true);
});

test("the refusal names the field and all three values", () => {
  const refused = readLotQualityGrade("EXCELLENT");
  assert.equal(refused.error.code, "LOT_QUALITY_INVALID");
  assert.equal(refused.error.field, "quality_grade");
  assert.deepEqual(refused.error.allowed, ["GOOD", "FAIR", "LIGHT"]);
  for (const code of LOT_QUALITY_CODES) {
    assert.ok(refused.error.message.includes(code), `the message names ${code}`);
  }
  assert.match(refused.error.message, /quality_grade/);
  assert.equal(readLotQualityGrade("good").error, null);
  assert.equal(readLotQualityGrade("good").value, "GOOD");
  assert.equal(readLotQualityGrade(undefined).value, null);
});

/* ------------------------------------------------------------------ *
 * The column: both startup paths, and a registered cloud migration     *
 * ------------------------------------------------------------------ */

const STATEMENT = "ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS quality_grade VARCHAR(20);";
const INITIALIZE_DATABASE_AT = SOURCE.indexOf("const initializeDatabase = async () =>");
const ENSURE_PRODUCT_ENTRY_AT = SOURCE.indexOf("const ensureProductEntrySchema = async (");

test("both startup schema paths declare the column, in the same words", () => {
  // Both, because `initializeDatabase` and `ensureProductEntrySchema` each run
  // `CREATE TABLE IF NOT EXISTS inventory_batches`: whichever runs first defines the table and the
  // other's ALTERs are what carry the rest, so declaring it in one path leaves the outcome
  // depending on call order. Same reasoning, and same shape, as locationScopeFoundation.test.js.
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
  // the column exists on every counter and on the cloud never -- the shape of the three outages in
  // cloudSchemaBaseline.js. Writing the file is not registering it: 011 was committed and left out
  // of the runner, and nothing errored.
  assert.ok(
    migrationFiles.includes("backend/migrations/cloud/051_lot_quality_grade.sql"),
    "049 must be named in scripts/run-cloud-migrations.js",
  );
  assert.ok(MIGRATION.includes(STATEMENT), "the migration runs exactly the startup statement");
  assert.match(MIGRATION, /ADD COLUMN IF NOT EXISTS/, "idempotent: the runner replays the whole list");
  // The reasoning lives in the comments, so the shape is judged on the SQL alone.
  const sql = MIGRATION.replace(/^\s*--.*$/gm, "").trim();
  assert.doesNotMatch(sql, /DEFAULT/i, "no default: an ungraded lot must keep saying so");
  assert.doesNotMatch(sql, /NOT NULL/i, "nullable, for the same reason");
  // Nothing else: a migration that also backfilled would be inventing grades for crates nobody
  // graded, which is the one thing the owner's "ye app ko kese pta chalega?" rules out.
  assert.doesNotMatch(sql, /\bUPDATE\b/i);
  assert.equal(sql.split(";").filter((part) => part.trim()).length, 1, "one statement, and that is all");
});

test("the grade is not claimed to have been on the hosted database already", () => {
  // `cloudSchemaBaseline.js` records one measured day (2026-09-21) on which the cloud held every
  // name in it. A column written three months later cannot be in that set, and putting it there
  // would exempt it from needing the migration above -- which is the exemption that caused the
  // outages the baseline exists to prevent.
  const baseline = require("./cloudSchemaBaseline");
  assert.ok(!baseline.columns.includes("inventory_batches.quality_grade"));
  assert.ok(!Object.prototype.hasOwnProperty.call(baseline.excused, "inventory_batches.quality_grade"));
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
    // `ensureProductEntrySchemaOnce()` runs on the opening-stock path and hands the pool one
    // multi-statement DDL script. A prepared statement cannot take more than one command, so a
    // script goes through exec() and answers with its last result, as productCode.test.js does it.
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
        device_id: "FZDEV-LOT-QUALITY",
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
    body: { idempotency_key: `lot-quality-test-${operationCounter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** 10 kg Apple at 100 on credit. `extra` goes on the bill, `line` on its one fruit. */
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
  "SELECT id, lot_name, quality_grade FROM inventory_batches ORDER BY id"
)).rows;

test("a stock arrival stores the grade it was given, in any case it was typed", async () => {
  for (const [sent, stored] of [["GOOD", "GOOD"], ["fair", "FAIR"], ["  Light ", "LIGHT"]]) {
    await withDatabase(async ({ db, context }) => {
      const saved = await call(server.createPurchaseBillHandler, {
        body: purchase({ quality_grade: sent }),
        context,
      });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const lots = await lotsOf(db);
      assert.equal(lots.length, 1);
      assert.equal(lots[0].quality_grade, stored, `${JSON.stringify(sent)} stores as ${stored}`);
    });
  }
});

test("an arrival that says nothing about quality stores NULL, not a grade", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, { body: purchase(), context });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lots = await lotsOf(db);
    assert.equal(lots[0].quality_grade, null, "nobody has said, and the row says so");
  });

  // And an explicitly blank one is the same answer: cleared, not 'FAIR'.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await lotsOf(db))[0].quality_grade, null);
  });
});

test("a grade that is not one of the three is refused, and nothing is saved", async () => {
  await withDatabase(async ({ db, context }) => {
    const refused = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "EXCELLENT" }),
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    for (const code of LOT_QUALITY_CODES) {
      assert.ok(refused.body.message.includes(code), `the refusal names ${code}`);
    }
    assert.match(refused.body.message, /quality_grade/);
    assert.deepEqual(await lotsOf(db), [], "the whole arrival was refused, not saved with it dropped");
    assert.deepEqual(
      (await db.query("SELECT id FROM purchases")).rows,
      [],
      "and no bill either",
    );
  });
});

test("each fruit of a multi-fruit arrival keeps its own grade", async () => {
  // The crates of one fruit are not the crates of another, and one tap per fruit is the whole
  // point: a single grade spread across the arrival would say the mangoes were as good as the
  // apples because they came on the same lorry.
  await withDatabase(async ({ db, context }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate)
      VALUES (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 200);
      UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL;
    `);
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({}, {
        items: [
          { product_id: 10, quantity: 10, purchase_rate: 100, lot_name: "Apple crate", quality_grade: "GOOD" },
          { product_id: 11, quantity: 5, purchase_rate: 180, lot_name: "Mango crate", quality_grade: "LIGHT" },
        ],
      }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(
      (await lotsOf(db)).map((lot) => [lot.lot_name, lot.quality_grade]),
      [["Apple crate", "GOOD"], ["Mango crate", "LIGHT"]],
    );
  });
});

test("pricing a credit bill in the evening does not wipe the grade the crates arrived with", async () => {
  // An arrival carries no rate; the rate is typed later and that reprices the whole bill, rewriting
  // the lot's row. The completion screen mentions no quality at all. Before `qualityGradeSent` this
  // put a NULL over a grade somebody had chosen looking at the fruit.
  await withDatabase(async ({ db, context }) => {
    const arrival = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "LIGHT", expected_purchase_rate: 90 }, {
        purchase_bill_status: "BILL_PENDING",
        purchase_type: "PENDING_BILL",
        items: [{
          product_id: 10, quantity: 10, lot_name: "Crate 1",
          expected_purchase_rate: 90, temporary_sale_rate: 140, quality_grade: "LIGHT",
        }],
      }),
      context,
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const purchaseId = arrival.body.purchase_id || arrival.body.purchase?.id;
    assert.ok(purchaseId, `the arrival was saved: ${JSON.stringify(arrival.body)}`);
    assert.equal((await lotsOf(db))[0].quality_grade, "LIGHT");

    // The one-fruit completion form: no `items`, and no mention of quality anywhere.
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
      (await lotsOf(db))[0].quality_grade,
      "LIGHT",
      "the evening's rate entry sent no quality, so the crates keep the one they were given",
    );
  });
});

test("completing a multi-fruit arrival keeps each fruit's grade, and takes a correction per line", async () => {
  // The per-fruit completion writes each lot through `rewritePurchaseBillLines`, a different
  // statement from the one-fruit path above. Driven rather than read: a grade kept on one path and
  // lost on the other is exactly the kind of difference nobody notices until a counter shows it.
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
          { product_id: 10, quantity: 10, lot_name: "Apple crate", expected_purchase_rate: 90, temporary_sale_rate: 140, quality_grade: "GOOD" },
          { product_id: 11, quantity: 5, lot_name: "Mango crate", expected_purchase_rate: 170, temporary_sale_rate: 240, quality_grade: "LIGHT" },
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
          // The apples' grade is corrected on the line; the mangoes' is not mentioned at all.
          { purchase_item_id: items[0].id, quantity: 10, purchase_rate: 100, quality_grade: "FAIR" },
          { purchase_item_id: items[1].id, quantity: 5, purchase_rate: 180 },
        ],
      },
      params: { id: String(purchaseId) },
      context,
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.deepEqual(
      (await lotsOf(db)).map((lot) => [lot.lot_name, lot.quality_grade]),
      [["Apple crate", "FAIR"], ["Mango crate", "LIGHT"]],
      "the line that sent a grade was obeyed; the line that said nothing kept its own",
    );
  });
});

test("an edit that does send a grade changes it, and an empty one clears it", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "GOOD" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const purchaseId = saved.body.purchase_id || saved.body.purchase?.id;

    const corrected = await call(server.updatePurchaseHandler, {
      body: {
        ...purchase(),
        product_id: 10,
        quantity: 10,
        purchase_rate: 100,
        quality_grade: "FAIR",
        reason: "Opened the crates: ordinary after all",
      },
      params: { id: String(purchaseId) },
      context,
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.equal((await lotsOf(db))[0].quality_grade, "FAIR");

    const cleared = await call(server.updatePurchaseHandler, {
      body: {
        ...purchase(),
        product_id: 10,
        quantity: 10,
        purchase_rate: 100,
        quality_grade: "",
        reason: "Not sure after all",
      },
      params: { id: String(purchaseId) },
      context,
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((await lotsOf(db))[0].quality_grade, null, "the grade is not a one-way door");
  });
});

test("a lot already on the shelf can be regraded, bill or no bill", async () => {
  // The owner's case: "kisi ka lot thda halka aa jata he" is often only clear once the crates are
  // open, which is after the bill. `lot_size` on such a lot is sent back to the bill to be changed
  // there (3 Dec 2026) because the bill owns it; the quality is on no bill, so it is the lot's own.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "GOOD" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];

    const regraded = await call(server.updateInventoryLotHandler, {
      body: { quality_grade: "light", reason: "Crates opened: lighter than it looked" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(regraded.status, 200, JSON.stringify(regraded.body));
    assert.equal((await lotsOf(db))[0].quality_grade, "LIGHT");
    assert.equal(
      (await db.query("SELECT purchase_id FROM inventory_batches WHERE id = $1", [lot.id])).rows[0].purchase_id !== null,
      true,
      "and this was a lot from a purchase bill, which is the case that matters",
    );
  });
});

test("an opening-stock lot is regraded without being asked for its cost again", async () => {
  // The opening-stock branch of the lot edit refuses a request with no cost rate, and takes the
  // notes from the body. A regrade carries neither, so without its own branch "this crate is
  // lighter than we thought" came back as "Enter valid lot details and cost rate", and sending the
  // cost to get past that would have cleared the notes.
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

    const regraded = await call(server.updateInventoryLotHandler, {
      body: { quality_grade: "LIGHT", reason: "Crates opened" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(regraded.status, 200, JSON.stringify(regraded.body));
    const after = (await db.query(
      "SELECT quality_grade, remarks, purchase_qty, purchase_rate, lot_name FROM inventory_batches WHERE id = $1",
      [lot.id],
    )).rows[0];
    assert.equal(after.quality_grade, "LIGHT");
    assert.equal(after.remarks, "Counted by Dhiraj", "the notes are not collateral damage");
    assert.equal(Number(after.purchase_qty), 8, "nor the quantity");
    assert.equal(Number(after.purchase_rate), 80, "nor the cost");
    assert.equal(after.lot_name, "Opening crate");
  });
});

test("regrading refuses a value that is not one of the three, and changes nothing", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "GOOD" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];

    const refused = await call(server.updateInventoryLotHandler, {
      body: { quality_grade: "SUPERB", reason: "Typo" },
      params: { lotId: String(lot.id) },
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "LOT_QUALITY_INVALID");
    assert.equal(refused.body.field, "quality_grade");
    assert.deepEqual(refused.body.allowed, ["GOOD", "FAIR", "LIGHT"]);
    assert.equal((await lotsOf(db))[0].quality_grade, "GOOD", "the stored grade is untouched");
  });
});

test("regrading is still Owner-or-Admin only", async () => {
  // The grade lives on the lot-edit path, which has always been `requireRateManager`. Adding a
  // field to a route must not be how the role check on it gets softer.
  await withDatabase(async ({ db, context, query }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "GOOD" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = (await lotsOf(db))[0];

    // A user who is neither Owner nor Admin: the handler resolves the actor from the database, so
    // the role is made real there rather than asserted in the request.
    await db.exec(`
      INSERT INTO users (id, username, password_hash, full_name, role_id, branch_id, company_id, active)
      SELECT 90, 'counter-hand', 'scrypt$not-a-real-hash', 'Counter hand', r.id, 1, 1, TRUE
      FROM roles r WHERE r.role_name = 'Cashier';
    `);
    assert.equal(
      (await db.query("SELECT id FROM users WHERE id = 90")).rows.length,
      1,
      "the non-manager user exists, so the 403 below is a role answer and not a missing row",
    );
    let statusCode = 200;
    let payload;
    await server.updateInventoryLotHandler({
      auth: { userId: 90, branchId: 1, companyId: 1, role: "Cashier" },
      body: { idempotency_key: "lot-quality-role-test", quality_grade: "LIGHT", reason: "Not mine to change" },
      params: { lotId: String(lot.id) },
      headers: {},
      v3OperationalContext: context,
    }, {
      status(code) { statusCode = code; return this; },
      json(value) { payload = value; return this; },
    });
    assert.equal(statusCode, 403, JSON.stringify(payload));
    assert.equal((await lotsOf(db))[0].quality_grade, "GOOD");
    assert.ok(query, "the rig's query helper is wired");
  });
});

test("opening stock takes a grade too, and refuses one that is not a grade", async () => {
  await withDatabase(async ({ db, context }) => {
    const added = await call(server.addOpeningStockLotsForProduct, {
      body: {
        opening_stock_lots: [{
          quantity: 8, purchase_rate: 80, sale_rate: 120,
          lot_name: "Opening crate", quality_grade: "fair",
        }],
      },
      params: { id: "10", productId: "10" },
      context,
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await lotsOf(db))[0].quality_grade, "FAIR");
  });

  await withDatabase(async ({ db, context }) => {
    const refused = await call(server.addOpeningStockLotsForProduct, {
      body: {
        opening_stock_lots: [{
          quantity: 8, purchase_rate: 80, sale_rate: 120,
          lot_name: "Opening crate", quality_grade: "BEST",
        }],
      },
      params: { id: "10", productId: "10" },
      context,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, /quality_grade/);
    assert.deepEqual(await lotsOf(db), []);
  });
});

/* ------------------------------------------------------------------ *
 * Reaching a counter: the incremental feed, and a fresh device's fill  *
 * ------------------------------------------------------------------ */

test("the grade travels on the inventory_lot change every counter pulls", async () => {
  // Migration 011's publication trigger builds its payload with `TO_JSONB(lot)`, so the column rides
  // along without being named -- which is worth running rather than reading, because a lot that is
  // not scoped to a company, branch and location publishes nothing at all.
  await withDatabase(async ({ db, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "GOOD" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const changes = (await db.query(
      `SELECT payload FROM sync_change_log
       WHERE entity_type = 'inventory_lot' ORDER BY change_id`
    )).rows;
    assert.ok(changes.length > 0, "the arrival published an inventory_lot change");
    assert.equal(
      changes[changes.length - 1].payload.quality_grade,
      "GOOD",
      "and it carries the grade",
    );
  });
});

test("a fresh device's reference bootstrap carries each lot's grade, blank ones included", async () => {
  await withDatabase(async ({ db, query, context }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate)
      VALUES (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 200);
      UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL;
    `);
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({}, {
        items: [
          { product_id: 10, quantity: 10, purchase_rate: 100, lot_name: "Graded", quality_grade: "FAIR" },
          { product_id: 11, quantity: 5, purchase_rate: 180, lot_name: "Ungraded" },
        ],
      }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    // Everything but the device's own assignment comes from the real database. The assignment is
    // scripted, as syncReferenceBootstrap.test.js scripts it: approving a device is a chain of
    // rows (authorized_devices, an approver) that has nothing to do with what a lot carries, and
    // building it here would make this test about device approval instead.
    const client = {
      query: async (sql, params) => {
        if (/FROM device_assignments/.test(sql)) {
          return { rows: [{
            device_id: context.device_id,
            company_id: 1,
            branch_id: 1,
            operational_location_id: context.operational_location_id,
            assignment_generation: 1,
            active: true,
          }] };
        }
        return query(sql, params);
      },
    };

    const snapshot = await captureReferenceBootstrap(client, {
      companyId: 1,
      branchId: 1,
      operationalLocationId: context.operational_location_id,
      deviceId: context.device_id,
      assignmentGeneration: 1,
    });
    const lots = snapshot.records
      .filter((row) => row.entity_type === "inventory_lot")
      .map((row) => [row.payload.lot_name, row.payload.quality_grade]);
    assert.deepEqual(lots, [["Graded", "FAIR"], ["Ungraded", null]]);
  });
});

/* ------------------------------------------------------------------ *
 * Reading it back                                                      *
 * ------------------------------------------------------------------ */

test("the stock screens' lot read returns the grade", () => {
  // `stockInventorySelectSql` is the select behind GET /inventory, GET /products/:id/lots and the
  // stock summary, so naming the column once covers all three. Checked against the source because
  // the claim is about the select list itself.
  const start = SOURCE.indexOf("const stockInventorySelectSql = `");
  const end = SOURCE.indexOf("`;", start);
  assert.ok(start > 0 && end > start, "the select must be findable");
  const sql = SOURCE.slice(start, end);
  assert.match(sql, /ib\.quality_grade,/);
  assert.match(sql, /ib\.lot_size,/, "beside the size it is read with");
});

test("GET /inventory serves that select, so it returns the grade too", async () => {
  await withDatabase(async ({ query, context }) => {
    const saved = await call(server.createPurchaseBillHandler, {
      body: purchase({ quality_grade: "LIGHT" }),
      context,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const start = SOURCE.indexOf("const stockInventorySelectSql = `");
    const sql = SOURCE.slice(start + "const stockInventorySelectSql = `".length, SOURCE.indexOf("`;", start));
    const rows = (await query(`${sql} WHERE ib.branch_id = $1`, [1])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].quality_grade, "LIGHT");
    assert.equal(rows[0].lot_name, "Crate 1", "and the rest of the row is unchanged");
  });
});
