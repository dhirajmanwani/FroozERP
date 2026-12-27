"use strict";

/**
 * A purchase may bring its supplier with it (9 Dec 2026).
 *
 * ## What happened
 *
 * The shop's cloud was down for a day and a half. Billing kept working and purchases could still
 * be entered, because both are queued on the device -- but the Add Supplier screen is cloud-only,
 * so a purchase from a supplier the device had never seen could not be entered at all. The owner:
 * "new supplier account b nhi bana paa rha tha ... jisme mera kaam b naa atke aur chori b naa ho."
 *
 * A device that was offline when the supplier first arrived has no `supplier_id` to send, because
 * the supplier does not exist anywhere yet. So the queued purchase carries the name that was
 * typed, and the replay to `POST /api/v3/purchase-bills` resolves it: one match in this company is
 * used, none creates the supplier -- a *name* and nothing else -- and the response says which it
 * was, because the same name typed slightly differently on two devices makes two supplier accounts
 * and the owner should see that while merging them is still a minute's work.
 *
 * What is pinned here, against the real schema (`initializeDatabase()`'s own SQL and then every
 * registered cloud migration, applied to PGlite):
 *   - a name with no id creates the supplier and the purchase, and reports the new id as created;
 *   - the same name again reuses that supplier, and reports it as not created;
 *   - the match ignores case and surrounding spaces;
 *   - another company's supplier of the same name is never matched or reused;
 *   - neither a usable id nor a name is refused with the sentence that names the Supplier box
 *     (27 Dec 2026: "Add New Supplier", the name of a button, said neither what was wrong nor what
 *     to do about it);
 *   - a blank name, and a name too long for the column, create nothing;
 *   - a purchase that fails after the supplier is resolved leaves no supplier behind.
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

// The app must be loaded through the sandbox before `server.js` is required: it stubs the storage
// adapter, blocks egress and keeps startup away from port 5000.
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
 * Two shops. Company 1 is this session's; company 2 is another shop with a supplier of exactly the
 * name company 1 is about to type, which is the row that must never be matched or reused.
 */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO companies (id, company_name, company_code) VALUES (2, 'Other Shop', 'OTHER-SHOP-2');
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES
    (40, 'Mandi Traders', 1, 0),
    (50, 'Ramesh Traders', 2, 0);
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
    const result = await db.query(sql, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  setConnectionResponder(() => ({ query, release: () => {} }));
  try {
    // The device scope a replayed purchase arrives with, as `v3WriteAdapter` resolves it.
    await db.exec("UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL");
    const location = (await db.query(
      "SELECT id FROM operational_locations WHERE company_id = 1 AND branch_id = 1 ORDER BY id LIMIT 1"
    )).rows[0] || (await db.query(
      `INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default)
       VALUES (1, 1, 'MAIN', 'Main counter', TRUE) RETURNING id`
    )).rows[0];
    const context = {
      company_id: 1,
      branch_id: 1,
      operational_location_id: location.id,
      device_id: "FZDEV-OFFLINE-SUPPLIER",
      user_id: 1,
      assignment_generation: 1,
    };
    return await run({ db, context });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationCounter = 0;

/** Replay one queued purchase, as the v3 adapter hands it to the handler after scoping. */
const save = async (context, body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.createPurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `offline-supplier-test-${operationCounter}`, ...body },
    params: {},
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** 10 kg Apple at 100 on credit: the smallest completed bill this schema will take. */
const purchase = (extra = {}) => ({
  branch_id: 1,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-12-09",
  freight_charges: 0,
  labour_charges: 0,
  other_charges: 0,
  paid_amount: 0,
  payment_date: null,
  purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
  ...extra,
});

const one = async (db, sql, values = []) => (await db.query(sql, values)).rows[0];
const all = async (db, sql, values = []) => (await db.query(sql, values)).rows;
const named = (db, name) => all(
  db,
  "SELECT id, supplier_name, company_id, supplier_type, opening_balance, active, mobile_number, firm_name FROM suppliers WHERE LOWER(supplier_name) = LOWER($1) ORDER BY id",
  [name],
);

/** The refusal when no supplier is chosen at all, exactly as `server.js` words it. */
const NO_SUPPLIER_MESSAGE = "Choose the supplier this maal came from in \"Supplier\" at the top, before saving.";

test("a purchase that names its supplier creates the supplier and the bill, and says it created it", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, purchase({ supplier_name: "Ramesh Traders" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const rows = await named(db, "Ramesh Traders");
    const mine = rows.filter((row) => Number(row.company_id) === 1);
    assert.equal(mine.length, 1, "one supplier, in this company");
    assert.deepEqual(saved.body.supplier, { id: mine[0].id, name: "Ramesh Traders", created: true });

    // The bill is filed under it, and so is its lot.
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(bill.supplier_id, mine[0].id);
    assert.equal(bill.supplier_name, "Ramesh Traders");
    assert.equal(Number(bill.net_payable) > 0, true, "the purchase itself was saved, not just the supplier");
    const lots = await all(db, "SELECT supplier_id, supplier_name FROM inventory_batches WHERE purchase_id = $1", [bill.id]);
    assert.deepEqual(lots, [{ supplier_id: mine[0].id, supplier_name: "Ramesh Traders" }]);

    // A name and nothing more: no invented mobile number, firm name or opening balance.
    assert.equal(mine[0].mobile_number, null);
    assert.equal(mine[0].firm_name, null);
    assert.equal(Number(mine[0].opening_balance), 0);
    assert.equal(mine[0].supplier_type, "LOCAL_SUPPLIER", "the column default, not a guess");
    assert.equal(mine[0].active, true);
  });
});

test("the same name again reuses that supplier and says it created nothing", async () => {
  await withDatabase(async ({ db, context }) => {
    const first = await save(context, purchase({ supplier_name: "Ramesh Traders" }));
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await save(context, purchase({ supplier_name: "Ramesh Traders" }));
    assert.equal(second.status, 201, JSON.stringify(second.body));

    assert.equal(second.body.supplier.id, first.body.supplier.id);
    assert.equal(second.body.supplier.created, false);
    assert.equal(second.body.supplier.name, "Ramesh Traders");
    const mine = (await named(db, "Ramesh Traders")).filter((row) => Number(row.company_id) === 1);
    assert.equal(mine.length, 1, "the second purchase made no second supplier");
  });
});

test("the match ignores case and surrounding spaces", async () => {
  await withDatabase(async ({ db, context }) => {
    const first = await save(context, purchase({ supplier_name: "Ramesh Traders" }));
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await save(context, purchase({ supplier_name: "  ramesh traders " }));
    assert.equal(second.status, 201, JSON.stringify(second.body));

    assert.equal(second.body.supplier.id, first.body.supplier.id);
    assert.equal(second.body.supplier.created, false);
    assert.equal(second.body.supplier.name, "Ramesh Traders", "the name as it was first saved");
    const mine = (await named(db, "Ramesh Traders")).filter((row) => Number(row.company_id) === 1);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].supplier_name, "Ramesh Traders", "the stored name is not rewritten");
  });
});

test("another company's supplier of the same name is never matched or reused", async () => {
  await withDatabase(async ({ db, context }) => {
    const before = await one(db, "SELECT * FROM suppliers WHERE id = 50");
    assert.equal(Number(before.company_id), 2, "the other shop's supplier, by the same name");

    const saved = await save(context, purchase({ supplier_name: "Ramesh Traders" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.notEqual(saved.body.supplier.id, 50, "the other shop's row is not borrowed");
    assert.equal(saved.body.supplier.created, true);

    const rows = await named(db, "Ramesh Traders");
    assert.deepEqual(
      rows.map((row) => Number(row.company_id)).sort(),
      [1, 2],
      "one supplier of that name per shop",
    );
    const mine = rows.find((row) => Number(row.company_id) === 1);
    assert.equal(saved.body.supplier.id, mine.id);
    const bill = await one(db, "SELECT supplier_id FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(bill.supplier_id, mine.id);
    assert.deepEqual(await one(db, "SELECT * FROM suppliers WHERE id = 50"), before, "the other shop's row is untouched");
    assert.equal(
      Number((await one(db, "SELECT COUNT(*) AS n FROM purchases WHERE supplier_id = 50")).n),
      0,
      "no purchase is filed against the other shop's supplier",
    );
  });
});

test("an id that exists is still used as it always was, and nothing is reported as created", async () => {
  await withDatabase(async ({ db, context }) => {
    // An id wins over a name, so an older app's payload behaves exactly as before.
    const saved = await save(context, purchase({ supplier_id: 40, supplier_name: "Ramesh Traders" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.supplier, { id: 40, name: "Mandi Traders", created: false });
    assert.equal((await named(db, "Ramesh Traders")).length, 1, "only the other shop's row exists");
    const bill = await one(db, "SELECT supplier_id FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(bill.supplier_id, 40);
  });
});

test("neither a usable id nor a name is refused exactly as before", async () => {
  await withDatabase(async ({ db, context }) => {
    for (const body of [
      purchase(),
      purchase({ supplier_id: null }),
      purchase({ supplier_id: 0 }),
      purchase({ supplier_id: "abc" }),
      purchase({ supplier_name: null }),
    ]) {
      const refused = await save(context, body);
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.deepEqual(refused.body, { message: NO_SUPPLIER_MESSAGE }, "the same message, and nothing added to it");
    }
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0);
  });
});

test("a blank or whitespace-only name is refused and creates nothing", async () => {
  await withDatabase(async ({ db, context }) => {
    for (const name of ["", "   ", "\t\n "]) {
      const refused = await save(context, purchase({ supplier_name: name }));
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.deepEqual(refused.body, { message: NO_SUPPLIER_MESSAGE });
    }
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM suppliers WHERE company_id = 1")).n), 1, "only the seeded supplier");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0);
  });
});

test("a name too long for the column is refused, not left to fail on the insert", async () => {
  await withDatabase(async ({ db, context }) => {
    const refused = await save(context, purchase({ supplier_name: "R".repeat(161) }));
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "SUPPLIER_NAME_INVALID");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM suppliers WHERE company_id = 1")).n), 1);

    // The longest name the column holds is a name, and is created.
    const accepted = await save(context, purchase({ supplier_name: "R".repeat(160) }));
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.supplier.created, true);
    assert.equal(accepted.body.supplier.name.length, 160);
  });
});

test("the same rule decides what a supplier may be called on POST /suppliers", async () => {
  // Otherwise the offline path and the ordinary path disagree: a supplier the shop can create from
  // a queued purchase and can never create again from the screen, or the other way round.
  const route = SOURCE.slice(SOURCE.indexOf('app.post("/suppliers"'), SOURCE.indexOf('app.get("/suppliers/:id"'));
  assert.match(route, /if \(!isUsableSupplierName\(supplier\.supplier_name\)/);
  const handler = SOURCE.slice(
    SOURCE.indexOf("const createPurchaseBillHandler = async"),
    SOURCE.indexOf('app.post("/purchase-bill"'),
  );
  assert.match(handler, /!isUsableSupplierName\(baseEntry\.supplierName\)/);
  assert.equal(server.isUsableSupplierName("Ramesh Traders"), true);
  assert.equal(server.isUsableSupplierName("  Ramesh Traders  "), true);
  assert.equal(server.isUsableSupplierName("   "), false);
  assert.equal(server.isUsableSupplierName(""), false);
  assert.equal(server.isUsableSupplierName(null), false);
  assert.equal(server.isUsableSupplierName(undefined), false);
  assert.equal(server.isUsableSupplierName(12345), false, "a name is text");
  assert.equal(server.isUsableSupplierName("R".repeat(160)), true);
  assert.equal(server.isUsableSupplierName("R".repeat(161)), false);
  assert.equal(server.isUsableSupplierName(` ${"R".repeat(160)} `), true, "the spaces are not part of the name");
});

test("a purchase that fails after its supplier is resolved leaves no supplier behind", async () => {
  await withDatabase(async ({ db, context }) => {
    // A fruit this company does not have: refused after the supplier has been resolved, by the
    // scope check the handler already ran. The whole request rolls back, the new supplier with it.
    const refused = await save(context, purchase({
      supplier_name: "Ghost Traders",
      items: [{ product_id: 999, quantity: 10, purchase_rate: 100 }],
    }));
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "PURCHASE_REFERENCE_SCOPE_MISMATCH");
    assert.equal((await named(db, "Ghost Traders")).length, 0, "no supplier survived the rollback");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0);

    // And the shop can still enter that purchase once the fruit is right: the name is free.
    const saved = await save(context, purchase({ supplier_name: "Ghost Traders" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(saved.body.supplier.created, true);
    assert.equal((await named(db, "Ghost Traders")).length, 1);
  });
});

test("the supplier is resolved on the caller's transaction, under the company-and-name lock", () => {
  const resolver = SOURCE.slice(
    SOURCE.indexOf("const resolveSupplierForPurchase = async"),
    SOURCE.indexOf("const validatePurchaseEntry = "),
  );
  // Scoped by a strict equality on the company, exactly as the handler's own supplier scope check
  // is: a row with another company, or with none, is neither matched nor reused.
  assert.match(resolver, /AND company_id = \$2/);
  assert.match(resolver, /WHERE LOWER\(supplier_name\) = LOWER\(\$1\)/);
  assert.match(resolver, /AND active IS DISTINCT FROM FALSE/);
  assert.match(resolver, /INSERT INTO suppliers \(supplier_name, company_id\)/, "a row with no company reaches no device");
  // The lock comes first, so two devices replaying the same new supplier make one row, not two.
  assert.ok(
    resolver.indexOf("pg_advisory_xact_lock") < resolver.indexOf("FROM suppliers"),
    "the name is locked before it is looked for",
  );
  assert.doesNotMatch(resolver, /\bpool\.query\b/, "it must run on the caller's transaction, not its own connection");

  const handler = SOURCE.slice(
    SOURCE.indexOf("const createPurchaseBillHandler = async"),
    SOURCE.indexOf('app.post("/purchase-bill"'),
  );
  const begin = handler.indexOf('await client.query("BEGIN")');
  const resolve = handler.indexOf("await resolveSupplierForPurchase(client, {");
  const insertPurchase = handler.indexOf("INSERT INTO purchases");
  assert.ok(begin > 0 && resolve > begin, "resolved inside the transaction");
  assert.ok(insertPurchase > resolve, "and before any of the purchase is written");
  // The company comes from the verified session, never from the body the device sent.
  assert.match(
    handler,
    /companyId: parsePositiveInteger\(context\?\.company_id\) \|\| parsePositiveInteger\(req\.auth\?\.companyId\)/,
  );
});
