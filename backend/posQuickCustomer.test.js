"use strict";

/**
 * Opening a customer account at the till, against a real Postgres (PGlite).
 *
 * The owner, 28 Dec 2026:
 *
 *   "credit sirf usi ko de sak rhe he jiska account me naam save he. Esa ho ki apn usi time jaha
 *    walk in customer wala vaha pr ... add customer account kr ke sakte he."
 *
 * Credit needed an account, and an account could only be opened in the back office, so the queue
 * waited. `POST /pos/customers` opens it from the till instead.
 *
 * Pinned here:
 *   - a name and a number open a real, active, non-system account at zero, in the caller's company;
 *   - a number that already belongs to somebody answers with that somebody and writes nothing, so
 *     one person can never end up with two accounts splitting their udhaar;
 *   - a blank or placeholder name, and a half-typed number, are refused by name;
 *   - the route carries no money: nothing it accepts can set or restate an opening balance;
 *   - a cashier may use it (they already ring up the bill), and a role that may not bill may not.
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
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const USER_ID = 7;
const DEVICE_ID = "FZDEV-POS-CUSTOMER";
const token = issueDeviceSession({ userId: USER_ID, deviceId: DEVICE_ID, companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const SCHEMA = `
  CREATE TABLE customers (
    id SERIAL PRIMARY KEY,
    customer_name TEXT,
    customer_type TEXT,
    mobile_number TEXT,
    address TEXT,
    notes TEXT,
    opening_balance NUMERIC(14,2) DEFAULT 0,
    active BOOLEAN DEFAULT TRUE,
    system_account BOOLEAN DEFAULT FALSE,
    company_id INTEGER
  );
  INSERT INTO customers (customer_name, customer_type, mobile_number, opening_balance, active, system_account, company_id)
  VALUES
    ('Ravi Traders', 'RETAIL', '9876543210', 250, TRUE, FALSE, 1),
    ('Walk-in Customer', 'RETAIL', NULL, 0, TRUE, TRUE, 1);
`;

const PERMISSION_SQL = /FROM\s+users\s+u\s+JOIN\s+roles\s+r/i;
const counterRow = (role, permissions = {}) => ({
  id: USER_ID, full_name: "Rig Counter", username: "rig", branch_id: 1, role_name: role, permissions,
});
const revocationAnswer = (sql) => (
  /SELECT session_revocation_version FROM users WHERE id = \$1 AND active IS DISTINCT FROM FALSE/i.test(sql.replace(/\s+/g, " "))
    ? { rows: [{ session_revocation_version: 0 }], rowCount: 1 }
    : undefined
);

/** The route under a real database, with the caller's role scripted. */
const withDatabase = async (run, { role = "Cashier", permissions = {} } = {}) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(SCHEMA);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    const revoked = revocationAnswer(sql);
    if (revoked) return revoked;
    if (PERMISSION_SQL.test(sql)) return { rows: [counterRow(role, permissions)], rowCount: 1 };
    const result = await db.query(sql, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  try {
    return await run({
      db,
      rows: async () => (await db.query("SELECT * FROM customers ORDER BY id")).rows,
    });
  } finally {
    clearQueryResponder();
    await db.close();
  }
};

const open = (body) => probe(app, "POST", "/pos/customers", headers, body);

test("a name and a number open a real account, at zero, in the caller's company", async () => {
  await withDatabase(async ({ rows }) => {
    const response = await open({ customer_name: "Imran Bhai", mobile_number: "98-1234 5678", address: "Sadar Bazar" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.existing, false);
    const saved = response.body.customer;
    assert.equal(saved.customer_name, "Imran Bhai");
    assert.equal(saved.mobile_number, "9812345678", "the number is stored as digits, however it was typed");
    assert.equal(saved.address, "Sadar Bazar");
    assert.equal(Number(saved.opening_balance), 0, "an account opened at the till owes nothing yet");
    assert.equal(saved.active, true);
    assert.equal(saved.system_account, false);
    assert.equal(saved.customer_type, "RETAIL");
    assert.equal(saved.company_id, 1, "or the account is invisible to every company-scoped reader");
    assert.match(saved.notes, /Opened at the till by Rig Counter/);
    assert.equal((await rows()).length, 3);
  });
});

test("a number that is already somebody's answers with that somebody and writes nothing", async () => {
  await withDatabase(async ({ rows }) => {
    const response = await open({ customer_name: "Ravi", mobile_number: "9876543210" });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.existing, true);
    assert.equal(response.body.customer.customer_name, "Ravi Traders", "the account is never renamed from a till");
    assert.equal(Number(response.body.customer.opening_balance), 250, "and what they owe is left alone");
    assert.equal((await rows()).length, 2, "no second account for one person");
  });
});

test("a blank or placeholder name is refused by name", async () => {
  await withDatabase(async ({ rows }) => {
    for (const name of ["", "   ", "Walk-in Customer", "walk in customer", "customer"]) {
      const response = await open({ customer_name: name, mobile_number: "9812345678" });
      assert.equal(response.status, 400, `${name || "(blank)"}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.code, "POS_CUSTOMER_NAME_REQUIRED");
    }
    assert.equal((await rows()).length, 2);
  });
});

test("a half-typed number is refused by name, and nothing is saved", async () => {
  await withDatabase(async ({ rows }) => {
    for (const mobile of ["", "98123", "98 76 54", "abcdefghij"]) {
      const response = await open({ customer_name: "Imran Bhai", mobile_number: mobile });
      assert.equal(response.status, 400, `${mobile || "(blank)"}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.code, "POS_CUSTOMER_MOBILE_REQUIRED");
    }
    assert.equal((await rows()).length, 2);
  });
});

test("the route carries no money: an opening balance in the body is ignored", async () => {
  await withDatabase(async () => {
    const response = await open({
      customer_name: "Imran Bhai",
      mobile_number: "9812345678",
      opening_balance: 5000,
      active: false,
      system_account: true,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(Number(response.body.customer.opening_balance), 0);
    assert.equal(response.body.customer.active, true);
    assert.equal(response.body.customer.system_account, false);
  });
});

test("a role that may not bill may not open an account either", async () => {
  await withDatabase(async ({ rows }) => {
    const response = await open({ customer_name: "Imran Bhai", mobile_number: "9812345678" });
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.code, "POS_CUSTOMER_PERMISSION_REQUIRED");
    assert.equal((await rows()).length, 2);
  }, { role: "Manager", permissions: { billing: false } });
});

test("the till's route is not the master route, which can still restate a debt", () => {
  const route = SOURCE.slice(SOURCE.indexOf('app.post("/pos/customers"'), SOURCE.indexOf('app.put("/customers/:id"'));
  assert.ok(route.length > 0, "the route is there");
  assert.match(route, /getPermissionUser\(req\.auth\.userId, "billing"/, "it asks the billing permission, not customer_accounts");
  assert.doesNotMatch(route, /req\.body[^\n]*(opening_balance|active|system_account)/, "nothing about money or status is read from the body");
  assert.match(route, /VALUES \(\$1, 'RETAIL', \$2, \$3, \$4, 0, TRUE, FALSE, \$5\)/, "the money and status columns are constants");
  assert.match(SOURCE, /getPermissionUser\(req\.auth\.userId, "customer_accounts"/, "the master route still guards itself");
});
