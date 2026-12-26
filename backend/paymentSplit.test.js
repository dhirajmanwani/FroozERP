"use strict";

/**
 * Paying a supplier part cash, part online (26 Dec 2026). The owner: "kya me payment supplier ko
 * mix payment mode me kr skta hu? matlab aada cash aada online."
 *
 * The pure rules of `paymentSplit.js` are pinned first, then the whole path on PGlite: a bill paid
 * half cash and half UPI is saved as two ordinary payments sharing a `payment_group_id`, only the
 * part that clears the bill earns the rebate, the supplier's outstanding reaches zero, and
 * cancelling either part cancels the whole payment.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const paymentSplit = require("./paymentSplit");

test("the parts must add up to the payment, and two of them must carry money", () => {
  const good = paymentSplit.readSplitPayment({ split: { CASH: "5000", UPI: "5000" }, total: 10000 });
  assert.equal(good.error, "");
  assert.deepEqual(good.rows, [{ mode: "CASH", amount: 5000 }, { mode: "UPI", amount: 5000 }]);

  assert.match(paymentSplit.readSplitPayment({ split: { CASH: "4000", UPI: "5000" }, total: 10000 }).error, /₹1000\.00 is still to be put/);
  assert.match(paymentSplit.readSplitPayment({ split: { CASH: "6000", UPI: "5000" }, total: 10000 }).error, /₹1000\.00 more/);
  assert.match(paymentSplit.readSplitPayment({ split: { CASH: "10000" }, total: 10000 }).error, /Choose Cash as the mode/);
  assert.match(paymentSplit.readSplitPayment({ split: {}, total: 10000 }).error, /at least two/);
  assert.equal(paymentSplit.readSplitPayment({ split: { CASH: "abc", UPI: "5000" }, total: 10000 }).errorMode, "CASH");
});

test("the frontend mirror carries the same rules", () => {
  const mirror = fs.readFileSync(path.join(__dirname, "..", "frontend", "src", "local", "paymentSplit.js"), "utf8");
  assert.match(mirror, /Fill in at least two of the boxes/);
  assert.match(mirror, /is still to be put in a box/);
  assert.match(mirror, /\["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"\]/);
});

// ---------------------------------------------------------------------------------------------
// The whole path, on PGlite
// ---------------------------------------------------------------------------------------------

const { loadServerApp, probe, setQueryResponder, clearQueryResponder, setConnectionResponder, clearConnectionResponder } = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const server = require("./server");
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const headers = {
  authorization: `Bearer ${issueDeviceSession({ userId: 1, deviceId: "FZDEV-SPLIT-PAY", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY })}`,
  "content-type": "application/json",
};

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const BOOTSTRAP = (() => {
  const opener = "await pool.query(`";
  const start = SOURCE.indexOf(opener, SOURCE.indexOf("const initializeDatabase = async")) + opener.length;
  const end = SOURCE.indexOf("`);", start);
  const sql = SOURCE.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
  const { migrationFiles } = require("../scripts/run-cloud-migrations.js");
  return [sql, ...migrationFiles.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))];
})();

const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (40, 'Neeraj Fruits', 1, 0);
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
    return await run({ db });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationCounter = 0;
const call = async (handler, { body = {}, params = {} } = {}) => {
  let statusCode = 200;
  let payload;
  const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
  operationCounter += 1;
  await handler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `split-pay-test-${operationCounter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};

const saveCreditBill = async () => {
  const saved = await call(server.createPurchaseBillHandler, {
    body: {
      supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT",
      purchase_date: "2026-12-02", freight_charges: 0, labour_charges: 0, other_charges: 0,
      paid_amount: 0, payment_date: null, purchase_charges: [],
      items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  return saved.body.purchase_id;
};

const pay = (body) => probe(app, "POST", "/accounts/payments", headers, {
  account_key: "SUPPLIER-40", payment_action: "PAY_SUPPLIER", payment_mode: "CASH", ...body,
});
const outstanding = async () => {
  const summary = await probe(app, "GET", "/supplier-summary?supplier_id=40", headers);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  return Number(summary.body.suppliers[0].outstanding_balance);
};
const rows = async (db) => (await db.query(
  "SELECT id, payment_amount, rebate_amount, payment_mode, payment_group_id, cancelled, purchase_id FROM supplier_payments ORDER BY id"
)).rows;

test("a bill paid half cash and half UPI is two payments, one rebate, nothing owed", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await saveCreditBill();
    // Apple 1000 + 2% mandi = 1020 gross; paid the next day earns the 2% rebate, so 999.60 clears it.
    const paid = await pay({
      purchase_id: bill, amount: 999.6, payment_date: "2026-12-03",
      payment_splits: { CASH: "499.60", UPI: "500" },
    });
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    assert.ok(paid.body.payment_group_id);
    assert.deepEqual(paid.body.split, [{ mode: "CASH", amount: 499.6 }, { mode: "UPI", amount: 500 }]);
    assert.equal(paid.body.total_paid, 999.6);

    const saved = await rows(db);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map((row) => [row.payment_mode, Number(row.payment_amount), Number(row.rebate_amount), Number(row.purchase_id)]), [
      ["CASH", 499.6, 0, bill],
      ["UPI", 500, 20.4, bill],
    ], "only the part that clears the bill earns the rebate");
    assert.equal(saved[0].payment_group_id, saved[1].payment_group_id, "one payment to the owner, so one group");
    assert.equal(await outstanding(), 0);
  });
});

test("a split that does not add up is refused and nothing is written", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await saveCreditBill();
    const short = await pay({
      purchase_id: bill, amount: 999.6, payment_date: "2026-12-03",
      payment_splits: { CASH: "400", UPI: "500" },
    });
    assert.equal(short.status, 400);
    assert.equal(short.body.code, "SPLIT_PAYMENT_INVALID");
    assert.match(short.body.message, /₹99\.60 is still to be put/);
    assert.deepEqual(await rows(db), []);
    assert.equal(await outstanding(), 1020);
  });
});

test("cancelling either half cancels the whole split payment", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await saveCreditBill();
    const paid = await pay({
      purchase_id: bill, amount: 999.6, payment_date: "2026-12-03",
      payment_splits: { CASH: "499.60", UPI: "500" },
    });
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    const [cash] = await rows(db);
    const cancelled = await probe(app, "POST", `/supplier-payments/${cash.id}/cancel`, headers, { reason: "Wrong supplier" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const after = await rows(db);
    assert.deepEqual(after.map((row) => row.cancelled), [true, true]);
    assert.equal(await outstanding(), 1020, "the bill is open again, in full");
  });
});

test("a payment with no bill can be split too, and the rebate received rides one part", async () => {
  await withDatabase(async ({ db }) => {
    const paid = await pay({
      amount: 1000, rebate_amount: 50, payment_date: "2026-12-03",
      payment_splits: { CASH: "600", BANK_TRANSFER: "400" },
    });
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    const saved = await rows(db);
    assert.deepEqual(saved.map((row) => [row.payment_mode, Number(row.payment_amount), Number(row.rebate_amount)]), [
      ["CASH", 600, 50],
      ["BANK_TRANSFER", 400, 0],
    ]);
    assert.equal(paid.body.total_rebate, 50, "the rebate is counted once, not once per part");
  });
});
