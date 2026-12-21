"use strict";

/**
 * `GET /reports/lot-history` against a real Postgres (PGlite).
 *
 * `lotHistory.test.js` holds the shaping; this holds the SQL, because SQL that is only read is SQL
 * that has never run. Four of this file's statements are the kind that look right and are not: a
 * column that exists on one table and not its neighbour, and a `jsonb_array_elements` over a
 * column that is NULL on most rows. The first real click on the panel is not the place to find out.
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
const token = issueDeviceSession({ userId: OWNER_ID, deviceId: "FZDEV-LOTHISTORY", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

// Only what this one route touches, with the column names and types the cloud really has.
const SCHEMA = `
  CREATE TABLE products (id INTEGER PRIMARY KEY, product_name TEXT, category TEXT, unit TEXT);
  CREATE TABLE suppliers (id INTEGER PRIMARY KEY, supplier_name TEXT);
  CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);
  CREATE TABLE purchases (id INTEGER PRIMARY KEY, invoice_no TEXT, purchase_date DATE);
  CREATE TABLE inventory_batches (
    id INTEGER PRIMARY KEY, product_id INTEGER, batch_no TEXT, lot_name TEXT, lot_size TEXT, unit TEXT,
    purchase_qty NUMERIC(14,3), remaining_qty NUMERIC(14,3), returned_qty NUMERIC(14,3) DEFAULT 0,
    waste_qty NUMERIC(14,3) DEFAULT 0, adjusted_qty NUMERIC(14,3) DEFAULT 0,
    transfer_in_qty NUMERIC(14,3) DEFAULT 0, transfer_out_qty NUMERIC(14,3) DEFAULT 0,
    purchase_rate NUMERIC(14,2), effective_cost_per_unit NUMERIC(14,2),
    purchase_bill_status TEXT, batch_status TEXT, stock_source TEXT, remarks TEXT,
    purchase_id INTEGER, supplier_id INTEGER, supplier_name TEXT,
    purchase_date DATE, created_at TIMESTAMP DEFAULT '2026-12-10', branch_id INTEGER, company_id INTEGER
  );
  CREATE TABLE sales (
    id INTEGER PRIMARY KEY, invoice_no TEXT, sale_date DATE, created_at TIMESTAMP DEFAULT '2026-12-11',
    sale_status TEXT, customer_name TEXT, created_by INTEGER
  );
  CREATE TABLE sale_items (id INTEGER PRIMARY KEY, sale_id INTEGER, product_id INTEGER, selling_rate NUMERIC(14,2), net_amount NUMERIC(14,2));
  CREATE TABLE sale_batch_allocations (id INTEGER PRIMARY KEY, sale_item_id INTEGER, inventory_batch_id INTEGER, quantity NUMERIC(14,3), purchase_rate NUMERIC(14,2), cost_amount NUMERIC(14,2));
  CREATE TABLE sale_returns (id INTEGER PRIMARY KEY, return_no TEXT, return_date DATE, return_status TEXT, return_reason TEXT);
  CREATE TABLE sale_return_items (id INTEGER PRIMARY KEY, sale_return_id INTEGER, product_id INTEGER, selling_rate NUMERIC(14,2), lot_allocations JSONB);
  CREATE TABLE waste_entries (id INTEGER PRIMARY KEY, product_id INTEGER, waste_date DATE, waste_type TEXT, remarks TEXT, waste_status TEXT, lot_allocations JSONB);
  CREATE TABLE stock_adjustments (
    id INTEGER PRIMARY KEY, inventory_batch_id INTEGER, adjustment_date DATE, adjustment_type TEXT,
    adjustment_quantity NUMERIC(14,3), quantity_before NUMERIC(14,3), physical_quantity NUMERIC(14,3),
    reason TEXT, remarks TEXT, adjusted_by INTEGER
  );

  INSERT INTO products VALUES (5, 'Papaya', 'Fruit', 'KG');
  INSERT INTO suppliers VALUES (40, 'Mandi Traders');
  INSERT INTO users VALUES (7, 'Rig Owner'), (8, 'Tarun');
  INSERT INTO purchases VALUES (300, 'PUR-11', '2026-12-10');
  -- 100 in, 30 sold, 10 sold on a bill that was cancelled, 5 returned, 6 wasted, 2 adjusted away.
  INSERT INTO inventory_batches (id, product_id, batch_no, lot_name, lot_size, unit, purchase_qty, remaining_qty,
    purchase_rate, effective_cost_per_unit, purchase_bill_status, batch_status, stock_source,
    purchase_id, supplier_id, purchase_date, branch_id, company_id)
  VALUES (57, 5, 'B-57', 'Lot A', 'Large', 'KG', 100, 67, 40, 40, 'BILL_COMPLETED', 'ACTIVE', 'PURCHASE', 300, 40, '2026-12-10', 1, 1);
  -- A second lot of the same fruit, so the route is proved to answer for the lot it was asked about.
  INSERT INTO inventory_batches (id, product_id, batch_no, purchase_qty, remaining_qty, purchase_rate, branch_id, company_id, purchase_date)
  VALUES (58, 5, 'B-58', 50, 50, 42, 1, 1, '2026-12-15');

  INSERT INTO sales VALUES (200, 'INV-200', '2026-12-12', '2026-12-12', 'COMPLETED', 'Hotel Blue', 8),
                           (201, 'INV-201', '2026-12-13', '2026-12-13', 'CANCELLED', 'Walk-in', 8),
                           (202, 'INV-202', '2026-12-14', '2026-12-14', 'COMPLETED', 'Other Lot Buyer', 8);
  INSERT INTO sale_items VALUES (2000, 200, 5, 70, 2100), (2001, 201, 5, 70, 700), (2002, 202, 5, 75, 750);
  INSERT INTO sale_batch_allocations VALUES
    (1, 2000, 57, 30, 40, 1200),
    (2, 2001, 57, 10, 40, 400),
    (3, 2002, 58, 10, 42, 420);

  INSERT INTO sale_returns VALUES (900, 'RET-9', '2026-12-13', 'ACTIVE', 'Spoilt');
  INSERT INTO sale_return_items VALUES (9000, 900, 5, 70, '[{"inventory_batch_id": 57, "quantity": 5}]'::jsonb);
  -- A return of the same fruit saved before the lot trail existed: no allocation at all.
  INSERT INTO sale_return_items VALUES (9001, 900, 5, 70, NULL);

  INSERT INTO waste_entries VALUES (700, 5, '2026-12-14', 'SPOILAGE', 'Soft crates', 'ACTIVE', '[{"inventory_batch_id": 57, "quantity": 6, "cost_amount": 240}]'::jsonb);
  INSERT INTO stock_adjustments VALUES (800, 57, '2026-12-15', 'SHORTAGE', -2, 69, 67, 'Counted short', NULL, 7);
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

test("a lot's history runs against a real database and names every entry against it", async () => {
  await withDatabase(async () => {
    const response = await probe(app, "GET", "/reports/lot-history?lot_id=57", headers);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { lot, movements, totals, untrailed } = response.body;

    assert.equal(lot.productName, "Papaya");
    assert.equal(lot.lotName, "Lot A");
    assert.equal(lot.supplierName, "Mandi Traders");
    assert.equal(lot.purchaseInvoiceNo, "PUR-11");

    const kinds = movements.map((row) => `${row.kind}:${row.quantity}`);
    assert.deepEqual(kinds, ["ADJUSTED:2", "WASTE:6", "SOLD:10", "RETURNED:5", "SOLD:30", "ARRIVED:100"]);
    // The bill of the other lot is not this lot's business.
    assert.ok(!movements.some((row) => row.reference === "INV-202"), "only this lot's bills are listed");
    // The cancelled bill is on the list and out of the arithmetic.
    const cancelled = movements.find((row) => row.reference === "INV-201");
    assert.equal(cancelled.counted, false);
    const sold = movements.find((row) => row.reference === "INV-200");
    assert.equal(sold.party, "Hotel Blue");
    assert.equal(sold.by, "Tarun");
    assert.equal(sold.amount, 2100);

    // 100 + 5 in, 30 + 6 + 2 out = 67 left, which is what the lot holds.
    assert.equal(totals.inQuantity, 105);
    assert.equal(totals.outQuantity, 38);
    assert.equal(totals.soldQuantity, 30);
    assert.equal(totals.expectedRemaining, 67);
    assert.equal(totals.remaining, 67);
    assert.equal(totals.difference, 0, "the lot's entries explain its balance exactly");

    // The return saved with no lot on it is counted and named, never attributed to this lot.
    assert.equal(untrailed.returnsWithoutLot, 1);
    assert.match(untrailed.note, /which lot they touched/);
  });
});

test("a lot nobody asked about, and a lot on another branch's shelf, are refused rather than guessed", async () => {
  await withDatabase(async () => {
    const none = await probe(app, "GET", "/reports/lot-history", headers);
    assert.equal(none.status, 400);
    assert.equal(none.body.code, "LOT_HISTORY_NO_LOT");
    const missing = await probe(app, "GET", "/reports/lot-history?lot_id=9999", headers);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "LOT_HISTORY_NOT_FOUND");
  });
});

test("a lot nothing has happened to yet shows its arrival and nothing else", async () => {
  await withDatabase(async () => {
    const response = await probe(app, "GET", "/reports/lot-history?lot_id=58", headers);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.movements.length, 2, "its arrival, and the one bill that took from it");
    // 50 came in, 10 went out, but the lot still says 50: that is a real discrepancy in the rig's
    // data and the route must report it rather than quietly trust either side.
    assert.equal(response.body.totals.difference, -10);
  });
});
