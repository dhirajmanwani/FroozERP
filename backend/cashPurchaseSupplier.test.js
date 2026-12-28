"use strict";

/**
 * The supplier account cash purchases are filed under (the owner, 28 Dec 2026).
 *
 *   "Cash wale purchase me hi ye feature. Credit wale ko hath nhi lagana.
 *    Aur cash payment isse jodh dena."
 *
 * He keeps one account in Accounts, made by himself, standing for the cash he buys maal with, and
 * every cash purchase goes against it. Today the app makes him pick it off the supplier list on
 * every such bill; this setting is how the app comes to know which account that is, so the screen
 * can choose it by itself. Credit purchases are untouched -- there the supplier is a different
 * mandi on every bill. The cash paid needs nothing of its own: a purchase's payment already belongs
 * to the purchase's own supplier.
 *
 * ## What is pinned here
 *
 * Against the real schema -- `initializeDatabase()`'s own SQL and then every registered cloud
 * migration, applied to PGlite -- and through the real routes, middleware included:
 *   - the column exists after the bootstrap, and migration 054 replays onto a database that already
 *     has it without complaint (the runner replays the whole list every time);
 *   - `GET /purchase-rules` carries the id, and carries `null` when nothing is named -- `null` is
 *     the state that must make the screen behave exactly as it does today, so it is asserted as
 *     `null` and not merely as falsy;
 *   - `GET /settings/purchase-rules` answers under the same key, so the Settings screen and Purchase
 *     Entry cannot read one setting two ways;
 *   - `PUT /settings/payment` saves it, clears it on an explicit `null`, and **keeps it when the key
 *     is absent** -- that last one is the path most likely to rot, because an older app sends this
 *     whole form without knowing the setting exists, and a COALESCE written the obvious way would
 *     make clearing impossible while an overwrite would silently unset his cash account;
 *   - a value that is not a positive integer is refused 400 rather than dropped, and nothing is
 *     written when it is;
 *   - the id travels in the settings bundle (`GET /settings`), so a device filled from the reference
 *     snapshot has it offline;
 *   - a stored id that no longer names a supplier is still served: no foreign key, so a deactivated
 *     account cannot stop the screen loading or the settings saving.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  loadServerApp,
  probe,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const MIGRATION_054 = path.join("backend", "migrations", "cloud", "054_cash_purchase_supplier.sql");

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

/** Two accounts in Accounts: the mandi he buys on credit from, and the one standing for his cash. */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES
    (40, 'Mandi Traders', 1, 0),
    (77, 'Cash Purchase', 1, 0);
  DELETE FROM mandi_tax_rules;
  INSERT INTO mandi_tax_rules (origin_type, tax_percent, active) VALUES ('LOCAL', 6, TRUE);
  -- A real row for the rig's user, because payment_settings.updated_by is a foreign key to it.
  INSERT INTO users (id, full_name, username, password_hash, role_id, branch_id, active)
    VALUES (7, 'Rig', 'rig-cash-supplier', 'scrypt$not-a-real-hash', 1, 1, TRUE);
`;

const app = loadServerApp();
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const USER_ID = 7;
const DEVICE_ID = "FZDEV-CASH-SUPPLIER";

const headersFor = (role = "Owner") => ({
  authorization: `Bearer ${issueDeviceSession({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    companyId: 1,
    branchId: 1,
    role,
    secret: TEST_SIGNING_KEY,
  })}`,
  "content-type": "application/json",
});

const normalise = (sql) => String(typeof sql === "object" && sql ? sql.text : sql || "").replace(/\s+/g, " ").trim();
const rows = (list) => ({ rows: list, rowCount: list.length });
const USER_SQL = /FROM users u\s+JOIN roles r|FROM users u JOIN roles r/;

/**
 * The device and staff rows `requireAuth` reads. Answered from the rig rather than seeded, the way
 * `deliverySettings.test.js` does it: what is under test here is one settings column, not the
 * device-approval chain, which has its own suites.
 */
const authScope = (sql, state) => {
  if (/FROM authorized_devices d/i.test(sql)) {
    return rows([{
      device_id: DEVICE_ID, device_status: "APPROVED", company_id: 1, branch_id: 1,
      operational_location_id: 10, assignment_generation: 1, fixed_operational: true, intended_usage: "POS",
      device_permissions: {}, device_assignment_active: true, location_active: true, branch_active: true,
      role_id: 1, is_default: true, staff_permissions: {}, staff_assignment_active: true, role_name: state.dbRole,
    }]);
  }
  if (/SELECT session_revocation_version FROM users/i.test(sql)) return rows([{ session_revocation_version: 0 }]);
  return undefined;
};

const withRoutes = async (run, { dbRole = "Owner" } = {}) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  for (const statement of BOOTSTRAP) await db.exec(statement);
  await db.exec(SEED);
  const state = { dbRole };
  const query = async (text, values) => {
    const sql = normalise(text);
    const scoped = authScope(sql, state);
    if (scoped) return scoped;
    if (USER_SQL.test(sql)) {
      return rows([{
        id: USER_ID, full_name: "Rig", username: "rig", branch_id: 1,
        role_name: state.dbRole, permissions: {},
      }]);
    }
    const result = await db.query(typeof text === "object" && text ? text.text : text, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  setConnectionResponder(() => ({ query, release: () => {} }));
  try {
    return await run({ db, headers: headersFor(dbRole) });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

const storedId = async (db) =>
  (await db.query("SELECT cash_purchase_supplier_id FROM payment_settings WHERE id = 1")).rows[0].cash_purchase_supplier_id;

const savePayment = (headers, body) => probe(app, "PUT", "/settings/payment", headers, body);

/** The settings form as the screen sends it, minus the one key each test is about. */
const paymentForm = (extra = {}) => ({
  business_upi_id: "frooz@upi",
  upi_payee_name: "Frooz Fruits",
  enable_upi_qr_on_invoice: true,
  show_upi_qr_on_all_bills: false,
  qr_display_size: "MEDIUM",
  enable_sales_mandi_tax: false,
  sales_mandi_tax_percent: 0,
  sales_mandi_tax_basis: "NET_AFTER_ALL_DISCOUNTS",
  sales_mandi_tax_effective_date: null,
  sales_mandi_tax_customer_scope: "REGISTERED_CUSTOMERS",
  sales_mandi_tax_product_scope: "ALL_PRODUCTS",
  sales_mandi_tax_disable_reason: null,
  ...extra,
});

// ---------------------------------------------------------------------------------------------
// The column itself
// ---------------------------------------------------------------------------------------------

test("the column exists after the bootstrap, nullable, with no default", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    for (const statement of BOOTSTRAP) await db.exec(statement);
    const column = (await db.query(`
      SELECT data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_name = 'payment_settings' AND column_name = 'cash_purchase_supplier_id'
    `)).rows[0];
    assert.ok(column, "payment_settings.cash_purchase_supplier_id is not declared");
    assert.equal(column.data_type, "integer");
    // "No account named" is a real state: it is what makes the screen keep asking, so it must be
    // storable and it must be what a shop that has not set this up reads.
    assert.equal(column.is_nullable, "YES");
    assert.equal(column.column_default, null, "a default would guess a supplier, and the wrong supplier is a real balance");
    assert.equal(await storedId(db), null, "the singleton must start with no account named");

    // No foreign key, so an account he deactivates cannot make the settings screen refuse to save.
    const constraints = (await db.query(`
      SELECT tc.constraint_type
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage k ON k.constraint_name = tc.constraint_name
      WHERE tc.table_name = 'payment_settings' AND k.column_name = 'cash_purchase_supplier_id'
    `)).rows.map((row) => row.constraint_type);
    assert.deepEqual(constraints, [], `expected no constraint on the column, saw ${constraints.join(", ")}`);
  } finally {
    await db.close();
  }
});

test("migration 054 is registered, carries the bootstrap's statement, and replays cleanly", async () => {
  const { migrationFiles } = require("../scripts/run-cloud-migrations.js");
  assert.ok(
    migrationFiles.includes(MIGRATION_054.split(path.sep).join("/")),
    "054 is not registered in scripts/run-cloud-migrations.js, so it reaches the hosted database never"
  );
  const migration = fs.readFileSync(path.join(__dirname, "migrations", "cloud", "054_cash_purchase_supplier.sql"), "utf8");
  const statement = "ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS cash_purchase_supplier_id INTEGER;";
  assert.ok(migration.includes(statement), "the migration must carry the bootstrap's statement word for word");
  assert.ok(SOURCE.includes(statement), "the bootstrap must carry the migration's statement word for word");

  // The runner replays the whole list every time, so the column already being there is the normal
  // case, not an error.
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    for (const statement2 of BOOTSTRAP) await db.exec(statement2);
    await db.exec(migration);
    await db.exec(migration);
    assert.equal(await storedId(db), null);
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Serving it
// ---------------------------------------------------------------------------------------------

test("GET /purchase-rules carries null until an account is named, then the id", async () => {
  await withRoutes(async ({ db, headers }) => {
    const before = await probe(app, "GET", "/purchase-rules", headers);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.ok("cashPurchaseSupplierId" in before.body, "the key must always be present, so the screen can tell apart 'not named' from 'old server'");
    assert.equal(before.body.cashPurchaseSupplierId, null);
    // The rules the screen already fetched are untouched.
    assert.equal(before.body.mandiTaxRules.length, 1);
    assert.ok(Array.isArray(before.body.rebateRules));

    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 77 WHERE id = 1");
    const after = await probe(app, "GET", "/purchase-rules", headers);
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(after.body.cashPurchaseSupplierId, 77);
    assert.equal(typeof after.body.cashPurchaseSupplierId, "number", "served as a number, never as text");
  });
});

test("GET /settings/purchase-rules answers under the same key", async () => {
  await withRoutes(async ({ db, headers }) => {
    const before = await probe(app, "GET", "/settings/purchase-rules", headers);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.cashPurchaseSupplierId, null);

    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 77 WHERE id = 1");
    const after = await probe(app, "GET", "/settings/purchase-rules", headers);
    assert.equal(after.body.cashPurchaseSupplierId, 77);
  });
});

test("an id that no longer names a supplier is still served, and settings still save", async () => {
  // There is no foreign key on purpose. A deactivated or deleted account must not break the screen's
  // load: the reader side falls back to asking, which is the same as no account having been named.
  await withRoutes(async ({ db, headers }) => {
    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 9999 WHERE id = 1");
    const read = await probe(app, "GET", "/purchase-rules", headers);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.cashPurchaseSupplierId, 9999);

    const saved = await savePayment(headers, paymentForm());
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(await storedId(db), 9999);
  });
});

test("zero and an empty string read as no account named, never as account zero", async () => {
  await withRoutes(async ({ db, headers }) => {
    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 0 WHERE id = 1");
    const read = await probe(app, "GET", "/purchase-rules", headers);
    assert.equal(read.body.cashPurchaseSupplierId, null, "0 names no supplier, so it must read as nothing named");
  });
});

test("the settings bundle carries it, so an offline device has it", async () => {
  await withRoutes(async ({ db, headers }) => {
    await db.query("UPDATE payment_settings SET cash_purchase_supplier_id = 77 WHERE id = 1");
    const bundle = await probe(app, "GET", "/settings", headers);
    assert.equal(bundle.status, 200, JSON.stringify(bundle.body));
    assert.equal(bundle.body.cashPurchaseSupplierId, 77);
    // Beside the purchase rules it travels with.
    assert.ok(Array.isArray(bundle.body.mandiTaxRules));
    assert.ok(Array.isArray(bundle.body.rebateRules));
  }, { dbRole: "Cashier" });
});

// ---------------------------------------------------------------------------------------------
// Saving it
// ---------------------------------------------------------------------------------------------

test("PUT /settings/payment saves the account", async () => {
  await withRoutes(async ({ db, headers }) => {
    const saved = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.cash_purchase_supplier_id, 77);
    assert.equal(await storedId(db), 77);
    // The rest of the form is saved as before; this setting rides along with it.
    assert.equal(saved.body.business_upi_id, "frooz@upi");
  });
});

test("a request that does not carry the key keeps the saved account", async () => {
  // An older app sends this whole form without knowing the setting exists. Overwriting from an
  // absent key would silently unset his cash account and the bills would quietly start asking again.
  await withRoutes(async ({ db, headers }) => {
    await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    const older = await savePayment(headers, paymentForm());
    assert.equal(older.status, 200, JSON.stringify(older.body));
    assert.equal(older.body.cash_purchase_supplier_id, 77);
    assert.equal(await storedId(db), 77);
  });
});

test("an explicit null clears it, and so does an empty box", async () => {
  await withRoutes(async ({ db, headers }) => {
    await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    const cleared = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: null }));
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.cash_purchase_supplier_id, null);
    assert.equal(await storedId(db), null, "going back to 'no account named' must be possible");

    await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    const blanked = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: "" }));
    assert.equal(blanked.status, 200, JSON.stringify(blanked.body));
    assert.equal(await storedId(db), null, "an empty box on the screen means the same as nothing named");
  });
});

test("a value that is not a positive integer is refused, and nothing is written", async () => {
  await withRoutes(async ({ db, headers }) => {
    await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    for (const bad of [0, -3, 2.5, "abc", "12abc", true, [], {}]) {
      const refused = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: bad }));
      assert.equal(refused.status, 400, `${JSON.stringify(bad)} was accepted: ${JSON.stringify(refused.body)}`);
      assert.match(String(refused.body.message), /supplier account/i);
      assert.equal(await storedId(db), 77, `${JSON.stringify(bad)} changed the stored account`);
    }
    // A numeric string from a <select> is a real id and must still be accepted.
    const fromSelect = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: "40" }));
    assert.equal(fromSelect.status, 200, JSON.stringify(fromSelect.body));
    assert.equal(await storedId(db), 40);
  });
});

test("only Owner or Admin can set it", async () => {
  await withRoutes(async ({ db, headers }) => {
    const refused = await savePayment(headers, paymentForm({ cash_purchase_supplier_id: 77 }));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(await storedId(db), null);
  }, { dbRole: "Cashier" });
});
