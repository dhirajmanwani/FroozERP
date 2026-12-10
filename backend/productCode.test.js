"use strict";

/**
 * The number the owner types at the counter: `products.product_code` (10 Dec 2026).
 *
 * ## What happened
 *
 * Every product was to have a code the owner could type into POS. The first attempt showed
 * `String(product.id)` as that code -- and the frontend's product list is filled from two different
 * places. Over HTTP from the cloud a product's `id` is an integer like 7; out of the device's own
 * SQLite snapshot it is the product's `global_id`, a long opaque string, and on the desktop the
 * snapshot usually wins. So the "code" on screen was not a number at all, and the owner typed
 * numbers into POS all morning with nothing ever matching. CLAUDE.md says the same thing from the
 * other side: entity ids are opaque strings and must never be coerced with `Number()`.
 *
 * The code is therefore its own field, and these are the rules it has to keep:
 *
 *   - unique per company, not globally -- two shops may each have a product 7;
 *   - stable and never reused, deactivation and deletion included;
 *   - assigned by the cloud, never by a device and never from a request body;
 *   - starting at 1 per company and counting up;
 *   - backfilled for every existing product in `ORDER BY id`, the same codes every time;
 *   - absent means null. Never 0, and never the id (CLAUDE.md, "Errors must never render as zero").
 *
 * It is not the product's identity. `products.id` and `products.global_id` stay that, and nothing
 * here joins, groups or looks a product up by its code.
 *
 * ## How this is run
 *
 * Against the real schema, as `offlinePurchaseSupplier.test.js` does it: `initializeDatabase()`'s own
 * SQL and then every migration registered in `scripts/run-cloud-migrations.js`, applied to PGlite.
 * That is deliberate -- the column and its unique index only reach a hosted deployment through
 * migration 035, so a migration that is missing or wrong fails here rather than on Railway.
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

/** The one statement of migration 035 that numbers existing rows, so the backfill can be re-run. */
const BACKFILL_SQL = (() => {
  const migration = fs.readFileSync(
    path.join(__dirname, "migrations", "cloud", "035_product_code.sql"),
    "utf8",
  );
  const start = migration.indexOf("WITH high_water AS");
  assert.ok(start > -1, "035 no longer carries the backfill this suite re-runs");
  return migration.slice(start);
})();

/**
 * Two shops, each with its own branch and counter, so a product can be created in either one.
 *
 * Company 1 is the seeded company every bootstrap makes; company 2 is another shop. Both matter:
 * the rule under test is that their codes are counted apart.
 */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO companies (id, company_name, company_code) VALUES (2, 'Other Shop', 'OTHER-SHOP-2');
  INSERT INTO branches (id, branch_name, company_id, active) VALUES (2, 'Other Shop Branch', 2, TRUE);
  INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default)
  VALUES (2, 2, 'OTHER-MAIN', 'Other shop counter', TRUE);
`;

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  for (const statement of BOOTSTRAP) await db.exec(statement);
  await db.exec(SEED);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    // `ensureProductEntrySchemaOnce()` runs on every products request and hands the pool one
    // multi-statement DDL script. A prepared statement cannot take more than one command, so a
    // script goes through exec() and answers with its last result, as a real connection does.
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
    // The bootstrap does not necessarily leave company 1 a location, so the counter is made here
    // when it is absent, exactly as `offlinePurchaseSupplier.test.js` does it.
    const locationOf = async (companyId, branchId) => ((await db.query(
      `SELECT id FROM operational_locations
       WHERE company_id = $1 AND branch_id = $2 ORDER BY id LIMIT 1`,
      [companyId, branchId],
    )).rows[0] || (await db.query(
      `INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default)
       VALUES ($1, $2, $3, 'Main counter', TRUE) RETURNING id`,
      [companyId, branchId, `MAIN-${companyId}-${branchId}`],
    )).rows[0]).id;
    /** The device scope a product create arrives with, as `v3WriteAdapter` resolves it. */
    const context = async (companyId, branchId) => ({
      company_id: companyId,
      branch_id: branchId,
      operational_location_id: await locationOf(companyId, branchId),
      device_id: `FZDEV-PRODUCT-CODE-${companyId}`,
      user_id: 1,
      assignment_generation: 1,
    });
    return await run({ db, context });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationCounter = 0;

/** Create one product, as the v3 adapter hands it to the handler after scoping. */
const createProduct = async (context, body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.createProductHandler({
    auth: { userId: 1, branchId: context.branch_id, companyId: context.company_id },
    body: {
      idempotency_key: `product-code-test-${operationCounter}`,
      product_name: "Apple",
      selling_rate: 150,
      unit: "KG",
      origin_type: "LOCAL",
      category: "Fruit",
      minimum_stock: 0,
      ...body,
    },
    params: {},
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** Deactivate one product through the route the Products screen uses. */
const deactivateProduct = async (context, productId, reason = "Not sold any more") => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.cancelProductHandler({
    auth: { userId: 1, branchId: context.branch_id, companyId: context.company_id },
    body: { idempotency_key: `product-code-test-${operationCounter}`, reason },
    params: { id: String(productId) },
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

const codesOf = async (db, companyId) => (await db.query(
  "SELECT id, product_code FROM products WHERE company_id = $1 ORDER BY id",
  [companyId],
)).rows.map((row) => [Number(row.id), row.product_code]);

// -------------------------------------------------------------------------------------------
// The schema the three parts of this change share
// -------------------------------------------------------------------------------------------

test("the column is an INTEGER and its uniqueness is per company, not global", async () => {
  await withDatabase(async ({ db }) => {
    const column = (await db.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_name = 'products' AND column_name = 'product_code'`,
    )).rows[0];
    assert.ok(column, "migration 035 did not reach the database this rig built");
    assert.equal(column.data_type, "integer");

    // Two shops, each with a product 7, is the case the owner's two counters make ordinary.
    await db.exec(`
      INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
      VALUES ('Apple', 'KG', 150, 1, 7), ('Apple', 'KG', 150, 2, 7);
    `);
    await assert.rejects(
      () => db.exec(`
        INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
        VALUES ('Mango', 'KG', 200, 1, 7);
      `),
      /unique|duplicate/i,
      "one company must not be able to hold the same code twice",
    );
  });
});

test("the column is declared in both startup paths, so neither can drift", () => {
  // `cloudSchemaCoverage.test.js` checks the migration behind `initializeDatabase()`. This checks
  // the other startup path -- `ensureProductEntrySchema`, which runs on the Products screen's own
  // requests. A column in one path and not the other makes the outcome depend on call order.
  const declarations = SOURCE.match(
    /ALTER TABLE products ADD COLUMN IF NOT EXISTS product_code INTEGER;/g,
  ) || [];
  assert.equal(declarations.length, 2, "both startup paths must declare products.product_code");
});

// -------------------------------------------------------------------------------------------
// Assignment on create
// -------------------------------------------------------------------------------------------

test("the first product of a company is 1, and the next one counts up", async () => {
  await withDatabase(async ({ db, context }) => {
    const scope = await context(1, 1);
    const first = await createProduct(scope, { product_name: "Apple" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.product.product_code, 1);

    const second = await createProduct(scope, { product_name: "Mango" });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.product.product_code, 2);

    assert.deepEqual(await codesOf(db, 1), [
      [Number(first.body.product.id), 1],
      [Number(second.body.product.id), 2],
    ]);
  });
});

test("the code is a number, and nothing about it is the product's id", async () => {
  await withDatabase(async ({ context }) => {
    const created = await createProduct(await context(1, 1), { product_name: "Apple" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const product = created.body.product;
    assert.equal(typeof product.product_code, "number", "the code travels as a JSON number");
    // The identity stays the identity: a long opaque global_id, and an integer id that is the
    // code's business in no way at all.
    assert.match(product.global_id, /^product-/);
    assert.notEqual(String(product.product_code), String(product.global_id));
  });
});

test("two companies number independently: both can hold 7", async () => {
  await withDatabase(async ({ db, context }) => {
    // Six products already in each shop's catalogue, as any shop in its second week has.
    await db.exec(`
      INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
      SELECT 'Old ' || n, 'KG', 100, 1, n FROM GENERATE_SERIES(1, 6) AS n;
      INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
      SELECT 'Old ' || n, 'KG', 100, 2, n FROM GENERATE_SERIES(1, 6) AS n;
    `);
    // Different category names on purpose: `product_categories_name_lower_unique_idx` is global,
    // not per company, so two shops cannot each own a category called "Fruit". That is a separate
    // quirk of this schema and nothing to do with the codes under test here.
    const firstShop = await createProduct(await context(1, 1), { product_name: "Shop One Apple" });
    const secondShop = await createProduct(await context(2, 2), {
      product_name: "Shop Two Apple",
      category: "Shop Two Fruit",
    });
    assert.equal(firstShop.status, 201, JSON.stringify(firstShop.body));
    assert.equal(secondShop.status, 201, JSON.stringify(secondShop.body));
    assert.equal(firstShop.body.product.product_code, 7);
    assert.equal(secondShop.body.product.product_code, 7, "the other shop's codes are its own");
  });
});

test("a product_code in the request body is ignored", async () => {
  await withDatabase(async ({ context }) => {
    // A device has no business naming a code, and an old or tampered build that sends one must not
    // be able to park a product on a number of its choosing -- nor to collide with a real one.
    const created = await createProduct(await context(1, 1), {
      product_name: "Apple",
      product_code: 4242,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.product.product_code, 1, "the cloud assigns the code, not the device");
  });
});

test("a device with no company scope still creates the product, with no code", async () => {
  await withDatabase(async ({ db, context }) => {
    const scope = { ...(await context(1, 1)), company_id: null };
    const created = await createProduct(scope, { product_name: "Unscoped Apple" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    // Null, not 0 and not the id: a product with no company is invisible to every company-scoped
    // reader, its code could be unique against nothing, and a number taken from a pool of its own
    // is one `scripts/cloud/backfill-company-scope.mjs` could collide with when it adopts the row.
    assert.equal(created.body.product.product_code, null);
    assert.equal(
      (await db.query("SELECT product_code FROM products WHERE company_id IS NULL")).rows[0].product_code,
      null,
    );
  });
});

// -------------------------------------------------------------------------------------------
// Stable and never reused
// -------------------------------------------------------------------------------------------

test("a deactivated product keeps its code, and the next product never gets it", async () => {
  await withDatabase(async ({ db, context }) => {
    const scope = await context(1, 1);
    const first = await createProduct(scope, { product_name: "Apple" });
    const second = await createProduct(scope, { product_name: "Mango" });
    assert.equal(second.body.product.product_code, 2);

    const removed = await deactivateProduct(scope, second.body.product.id);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.product.product_code, 2, "deactivating must not clear the code");
    assert.equal(removed.body.product.active, false);
    assert.ok(removed.body.product.deleted_at, "the route this tests is the soft delete");

    const third = await createProduct(scope, { product_name: "Kiwi" });
    assert.equal(third.body.product.product_code, 3, "2 is spent for ever, deleted or not");
    assert.deepEqual(await codesOf(db, 1), [
      [Number(first.body.product.id), 1],
      [Number(second.body.product.id), 2],
      [Number(third.body.product.id), 3],
    ]);
  });
});

test("editing a product does not touch its code", async () => {
  await withDatabase(async ({ db, context }) => {
    const scope = await context(1, 1);
    const created = await createProduct(scope, { product_name: "Apple" });
    // The PUT rewrites every column it knows about; the code is not one of them.
    await db.query(
      `UPDATE products SET product_name = 'Apple Royal', selling_rate = 180,
         entity_version = entity_version + 1 WHERE id = $1`,
      [created.body.product.id],
    );
    assert.deepEqual(await codesOf(db, 1), [[Number(created.body.product.id), 1]]);
  });
});

test("the next code is taken under the company's lock, and re-read every time", async () => {
  // What stops two devices creating a product at the same moment from both writing the same code.
  //
  // Said plainly: this rig cannot drive the race. PGlite is one connection, so two transactions
  // cannot be in flight at once here and no test in this file proves that the lock blocks a second
  // caller. What is proved is the two halves that can be: the lock is taken *before* the maximum is
  // read (below, off the source -- taking it after would make it decorative), and the maximum is
  // re-read inside each transaction rather than cached, so consecutive claims never repeat.
  const helper = (() => {
    const start = SOURCE.indexOf("const nextProductCodeForCompany = async");
    assert.ok(start > -1, "nextProductCodeForCompany has been renamed");
    return SOURCE.slice(start, SOURCE.indexOf("\n};", start));
  })();
  assert.ok(
    helper.indexOf("pg_advisory_xact_lock") < helper.indexOf("MAX(product_code)"),
    "the lock must be held before the maximum is read, or it decides nothing",
  );
  assert.match(helper, /product-code:\$\{companyId\}/, "the lock is per company, not global");
  assert.doesNotMatch(
    helper,
    /active|deleted_at/,
    "the maximum must be taken over every row, so a deactivated product's code stays spent",
  );

  await withDatabase(async ({ db }) => {
    await db.exec(`
      INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
      VALUES ('Old Apple', 'KG', 100, 1, 1);
    `);
    const claim = async () => {
      await db.exec("BEGIN");
      const code = await server.nextProductCodeForCompany(
        { query: (text, values) => db.query(text, values || []) },
        1,
      );
      await db.exec(`
        INSERT INTO products (product_name, unit, selling_rate, company_id, product_code)
        VALUES ('New ${code}', 'KG', 100, 1, ${code});
      `);
      await db.exec("COMMIT");
      return code;
    };
    assert.equal(await claim(), 2);
    assert.equal(await claim(), 3, "the maximum is re-read inside the lock, never cached");
  });
});

// -------------------------------------------------------------------------------------------
// The backfill in migration 035
// -------------------------------------------------------------------------------------------

test("the backfill numbers every existing product per company in id order", async () => {
  await withDatabase(async ({ db }) => {
    // The catalogue as it is on the shop's cloud today: products with no code, ids not contiguous,
    // one of them already deactivated (it is still in the pool and still gets a code), and 25 rows
    // with no company at all -- migration 009 added company_id and nothing filled it in.
    await db.exec(`
      INSERT INTO products (id, product_name, unit, selling_rate, company_id, active, deleted_at) VALUES
        (40, 'Mango', 'KG', 200, 1, TRUE, NULL),
        (12, 'Apple', 'KG', 150, 1, TRUE, NULL),
        (31, 'Banana', 'KG', 60, 1, FALSE, CURRENT_TIMESTAMP),
        (77, 'Kiwi', 'PCS', 40, 2, TRUE, NULL),
        (90, 'Papaya', 'KG', 50, NULL, TRUE, NULL);
      UPDATE products SET product_code = NULL;
    `);
    await db.exec(BACKFILL_SQL);

    assert.deepEqual(await codesOf(db, 1), [[12, 1], [31, 2], [40, 3]], "ORDER BY id, starting at 1");
    assert.deepEqual(await codesOf(db, 2), [[77, 1]], "the other shop starts at 1 as well");
    // A product with no company is left alone on purpose: numbering it would hand it a code the
    // company-scope repair could collide with when it adopts the row into its real company.
    assert.deepEqual(
      (await db.query("SELECT product_code FROM products WHERE company_id IS NULL")).rows,
      [{ product_code: null }],
    );
  });
});

test("the backfill is idempotent: a second run renumbers nothing", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, selling_rate, company_id) VALUES
        (12, 'Apple', 'KG', 150, 1),
        (40, 'Mango', 'KG', 200, 1);
      UPDATE products SET product_code = NULL;
    `);
    await db.exec(BACKFILL_SQL);
    const first = await codesOf(db, 1);
    await db.exec(BACKFILL_SQL);
    await db.exec(BACKFILL_SQL);
    assert.deepEqual(await codesOf(db, 1), first, "the runner replays the whole list every time");
    assert.deepEqual(first, [[12, 1], [40, 2]]);
  });
});

test("a re-run gives a late arrival the next code and overwrites nobody", async () => {
  await withDatabase(async ({ db }) => {
    await db.exec(`
      INSERT INTO products (id, product_name, unit, selling_rate, company_id) VALUES
        (12, 'Apple', 'KG', 150, 1),
        (40, 'Mango', 'KG', 200, 1);
      UPDATE products SET product_code = NULL;
    `);
    await db.exec(BACKFILL_SQL);
    // A row adopted into company 1 after the first run -- which is what
    // `scripts/cloud/backfill-company-scope.mjs` does to the shop's oldest products.
    await db.exec(`
      INSERT INTO products (id, product_name, unit, selling_rate, company_id)
      VALUES (3, 'Old Papaya', 'KG', 50, 1);
      UPDATE products SET product_code = NULL WHERE id = 3;
    `);
    await db.exec(BACKFILL_SQL);
    assert.deepEqual(
      await codesOf(db, 1),
      [[3, 3], [12, 1], [40, 2]],
      "the numbering continues above the high-water mark; it never reshuffles what is there",
    );
  });
});

// -------------------------------------------------------------------------------------------
// What a device and the UI are handed
// -------------------------------------------------------------------------------------------

test("the reference bootstrap carries product_code to a rebuilt device", async () => {
  // The payload that fills a counter rebuilt from nothing. This is the path that matters most: a
  // code the cloud assigns and the bootstrap does not carry is a code the desktop never sees, which
  // is the whole failure this change is undoing.
  const { captureReferenceBootstrap } = require("./syncReferenceBootstrap");
  await withDatabase(async ({ db, context }) => {
    const scope = await context(1, 1);
    const created = await createProduct(scope, { product_name: "Apple" });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    // The approved device the bootstrap is answered to.
    await db.query(
      `INSERT INTO authorized_devices (device_id, device_name, device_type, status, assigned_branch_id)
       VALUES ($1, 'Rebuilt counter', 'Desktop', 'APPROVED', $2)`,
      [scope.device_id, scope.branch_id],
    );
    await db.query(
      `INSERT INTO device_assignments (
         device_id, company_id, branch_id, operational_location_id, device_type, intended_usage,
         assignment_generation, active, approved_by
       ) VALUES ($1, $2, $3, $4, 'Desktop', 'POS', $5, TRUE, 1)`,
      [scope.device_id, scope.company_id, scope.branch_id, scope.operational_location_id, scope.assignment_generation],
    );

    const snapshot = await captureReferenceBootstrap(
      { query: (text, values) => db.query(text, values || []) },
      {
        deviceId: scope.device_id,
        companyId: scope.company_id,
        branchId: scope.branch_id,
        operationalLocationId: scope.operational_location_id,
        assignmentGeneration: scope.assignment_generation,
      },
    );
    const product = snapshot.records.find(
      (record) => record.entity_type === "product" && record.payload?.product_name === "Apple",
    );
    assert.ok(product, "the snapshot a rebuilt device is filled from carries no product at all");
    assert.equal(product.payload.product_code, 1, "a rebuilt counter must know the same codes");
  });
});

test("the inventory select list names product_code, so a lot row shows the same code", () => {
  // `GET /inventory`, `GET /products/:id/lots` and the lot report all share this one select list,
  // and it is explicit: a column not named here is a column the Inventory table does not get, which
  // is how a summary tile and its table come to disagree.
  const start = SOURCE.indexOf("const stockInventorySelectSql");
  const selectSql = SOURCE.slice(start, SOURCE.indexOf("`;", start));
  assert.ok(start > -1, "stockInventorySelectSql has been renamed");
  assert.match(selectSql, /\n\s*p\.product_code,/);
});
