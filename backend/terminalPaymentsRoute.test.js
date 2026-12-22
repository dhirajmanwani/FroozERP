"use strict";

/**
 * `GET /reports/terminal-payments` against a real Postgres (PGlite).
 *
 * The SQL joins two tables whose column names have bitten this project before (`sales` has
 * `invoice_no`, not `bill_no`) and leans on three COALESCE fallbacks for the time a payment was
 * taken. SQL that is only read is SQL that has never run.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  loadServerApp,
  probe,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const OWNER_ID = 7;
const token = issueDeviceSession({ userId: OWNER_ID, deviceId: "FZDEV-TERMINALPAY", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const SCHEMA = `
  CREATE TABLE sales (
    id INTEGER PRIMARY KEY, invoice_no TEXT, sale_date DATE, transaction_date DATE,
    bill_datetime TIMESTAMP, created_at TIMESTAMP DEFAULT '2026-12-22 09:00',
    sale_status TEXT, customer_name TEXT, branch_id INTEGER
  );
  CREATE TABLE sale_payments (
    id INTEGER PRIMARY KEY, sale_id INTEGER, payment_mode TEXT, amount NUMERIC(14,2),
    reference_number TEXT, payment_time TIMESTAMP, status TEXT
  );

  INSERT INTO sales VALUES
    (1, '221226-001', '2026-12-22', '2026-12-22', '2026-12-22 10:05', '2026-12-22 10:05', 'COMPLETED', 'Hotel Blue', 1),
    (2, '221226-002', '2026-12-22', '2026-12-22', '2026-12-22 10:30', '2026-12-22 10:30', 'COMPLETED', 'Walk-in', 1),
    (3, '221226-003', '2026-12-22', '2026-12-22', '2026-12-22 11:00', '2026-12-22 11:00', 'CANCELLED', 'Walk-in', 1),
    (4, '221226-004', '2026-12-22', '2026-12-22', '2026-12-22 11:30', '2026-12-22 11:30', 'COMPLETED', 'Other Branch', 2),
    (5, '211226-009', '2026-12-21', '2026-12-21', '2026-12-21 18:00', '2026-12-21 18:00', 'COMPLETED', 'Yesterday', 1);

  INSERT INTO sale_payments VALUES
    (10, 1, 'UPI', 500.00, 'AB12345678', '2026-12-22 10:06', 'POSTED'),
    (11, 2, 'CASH', 200.00, NULL, '2026-12-22 10:31', 'POSTED'),
    (12, 2, 'CARD', 300.00, 'CD23456789', '2026-12-22 10:32', 'POSTED'),
    (13, 3, 'UPI', 700.00, 'EF34567890', '2026-12-22 11:01', 'POSTED'),
    (14, 4, 'UPI', 900.00, NULL, '2026-12-22 11:31', 'POSTED'),
    (15, 5, 'UPI', 100.00, NULL, '2026-12-21 18:01', 'POSTED'),
    -- No payment_time at all: the bill's own time has to answer for it.
    (16, 1, 'CARD', 50.00, NULL, NULL, 'POSTED');
`;

const PERMISSION_SQL = /FROM\s+users\s+u\s+JOIN\s+roles\s+r/i;
const OWNER_ROW = { id: OWNER_ID, full_name: "Rig Owner", username: "rig", branch_id: 1, role_name: "Owner", permissions: {}, can_edit_sales: true, can_cancel_sales: true };

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(SCHEMA);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    if (/SELECT session_revocation_version FROM users WHERE id = \$1 AND active IS DISTINCT FROM FALSE/i.test(sql.replace(/\s+/g, " "))) {
      return { rows: [{ session_revocation_version: 0 }], rowCount: 1 };
    }
    if (PERMISSION_SQL.test(sql)) return { rows: [OWNER_ROW], rowCount: 1 };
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

test("the day's UPI and card payments are listed per payment, this branch only", async () => {
  await withDatabase(async () => {
    const response = await probe(app, "GET", "/reports/terminal-payments?date_from=2026-12-22&date_to=2026-12-22", headers);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { payments, totals } = response.body;

    const listed = payments.map((payment) => `${payment.billNo}:${payment.mode}:${payment.amount}`);
    assert.deepEqual(listed, [
      // The payment with no time of its own sorts by the bill's own 10:05, ahead of the 10:06 UPI.
      "221226-001:CARD:50",
      "221226-001:UPI:500",
      "221226-002:CARD:300",
      "221226-003:UPI:700",
    ]);
    assert.ok(!listed.some((entry) => entry.includes("CASH")), "cash never went through the machine");
    assert.ok(!listed.some((entry) => entry.startsWith("221226-004")), "another branch's bill is not this machine's");
    assert.ok(!listed.some((entry) => entry.startsWith("211226-009")), "yesterday is not today");

    // A mixed bill is two payments; the machine saw only the card half.
    const card = payments.find((payment) => payment.billNo === "221226-002");
    assert.equal(card.reference, "CD23456789");
    assert.equal(card.paidAt, "10:32");
    assert.equal(card.minute, 632);

    // A payment with no time of its own takes the bill's.
    const noTime = payments.find((payment) => payment.id === 16);
    assert.equal(noTime.paidAt, "10:05");

    // The cancelled bill's payment is listed and marked, not hidden: the machine still took it.
    const cancelled = payments.find((payment) => payment.billNo === "221226-003");
    assert.equal(cancelled.cancelled, true);

    assert.equal(totals.count, 4);
    assert.equal(totals.amount, 850, "500 + 50 + 300; the cancelled 700 is not money the shop kept");
    assert.equal(totals.cancelledAmount, 700);
    assert.equal(totals.upi, 500);
    assert.equal(totals.card, 350);
  });
});

test("a missing or malformed day is refused, never answered with an empty list", async () => {
  await withDatabase(async () => {
    const none = await probe(app, "GET", "/reports/terminal-payments", headers);
    assert.equal(none.status, 400);
    assert.equal(none.body.code, "TERMINAL_PAYMENTS_NO_DATE");
    const bad = await probe(app, "GET", "/reports/terminal-payments?date_from=22-12-2026", headers);
    assert.equal(bad.status, 400);
  });
});
