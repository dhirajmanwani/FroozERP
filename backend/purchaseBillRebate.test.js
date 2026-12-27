"use strict";

/**
 * The day-based supplier rebate and crate charges on purchase bills (30 Nov 2026), run against the
 * real schema: `initializeDatabase()`'s own SQL and then every registered cloud migration, applied
 * to PGlite.
 *
 * What is pinned:
 *   - a credit bill earns no rebate at completion; its lots cost gross / quantity;
 *   - a payment against the bill earns the rebate only when it clears the bill within a rule's
 *     window, on the whole gross, and the supplier's outstanding goes to 0; a part payment earns
 *     nothing; paying more than the bill needs, or against a settled bill, is refused;
 *   - "Paid now" in full earns the rule its payment date picks; short of the net, nothing;
 *   - the rule a client sends is ignored;
 *   - crate charges are priced from the charge types (a typed rate allowed), folded into the bill's
 *     other charges before they are shared across the fruits, and kept as lines;
 *   - a bill with payments against it cannot be edited or cancelled, and such a payment cannot be
 *     re-dated, re-priced or moved.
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
const purchaseRebate = require("./purchaseRebate");

const app = loadServerApp();
const server = require("./server");

const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const OWNER_ID = 1; // the bootstrap's seeded Owner
const token = issueDeviceSession({ userId: OWNER_ID, deviceId: "FZDEV-PURCHASE-REBATE", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const AUTH = { userId: OWNER_ID, branchId: 1, companyId: 1 };

/** The SQL `initializeDatabase()` runs, as written, with its two interpolations filled in. */
const bootstrapStatements = () => {
  const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const opener = "await pool.query(`";
  const start = source.indexOf(opener, source.indexOf("const initializeDatabase = async")) + opener.length;
  const end = source.indexOf("`);", start);
  const sql = source.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
  // Then every cloud migration, as the runner applies them: the multi-branch columns (company_id
  // and the rest) come from those, and 028 must replay cleanly over a bootstrapped database.
  const { migrationFiles } = require("../scripts/run-cloud-migrations.js");
  const migrations = migrationFiles.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
  return [sql, ...migrations];
};
const BOOTSTRAP = bootstrapStatements();

const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (40, 'Mandi Traders', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE), (11, 'Mango', 'KG', 'LOCAL', 1, TRUE);
  INSERT INTO charge_types (id, company_id, charge_name, basis, measure_unit, flat_rate, active) VALUES
    (1, 1, 'Crate', 'FLAT', 'crate', 10, TRUE),
    (2, 1, 'Old crate', 'FLAT', 'crate', 5, FALSE);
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

/** Call a purchase handler directly, as the v3 adapter would after scoping (no device context). */
const callHandler = async (handler, { body = {}, params = {} } = {}) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  // A key per call, as each device operation carries one: the purchase and lot global ids are built
  // from it, so two purchases without one would collide.
  operationCounter += 1;
  const keyed = { idempotency_key: `purchase-rebate-test-${operationCounter}`, ...body };
  await handler({ auth: AUTH, body: keyed, params, headers: {}, v3OperationalContext: undefined }, res);
  return { status: statusCode, body: payload };
};

const one = async (db, sql, values = []) => (await db.query(sql, values)).rows[0];
const money = (value) => Number(value);

/** 10 kg Apple at 100 = 1000, mandi 2% = 20, typed other 30, crates 5 x 10 + 2 x 12 typed = 74. */
const creditBill = (extra = {}) => ({
  supplier_id: 40,
  branch_id: 1,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-11-01",
  bill_number: "MT-1",
  freight_charges: 0,
  labour_charges: 0,
  other_charges: 30,
  paid_amount: 0,
  // An older app's choice of rule: ignored.
  rebate_rule_id: 1,
  payment_date: null,
  purchase_charges: [
    { charge_type_id: 1, quantity: 5 },
    { charge_type_id: 1, quantity: 2, manual_amount: 12 },
  ],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100, unit: "KG", origin_type: "LOCAL" }],
  ...extra,
});

const pay = (body) => probe(app, "POST", "/accounts/payments", headers, {
  account_key: "SUPPLIER-40", payment_action: "PAY_SUPPLIER", payment_mode: "CASH", ...body,
});

test("a credit bill earns no rebate at completion, and its crates are folded into its other charges", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const bill = await one(db, "SELECT *, TO_CHAR(purchase_date, 'YYYY-MM-DD') AS arrival FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(money(bill.other_charges), 104, "30 typed + 50 priced crates + 24 at the typed rate");
    assert.equal(money(bill.gross_amount), 1124);
    assert.equal(money(bill.rebate_amount), 0, "no rebate until it is paid");
    assert.equal(money(bill.net_payable), 1124);
    assert.equal(bill.rebate_rule_id, null, "the rule the client sent is ignored");
    assert.equal(bill.payment_timing, "Rebate when paid");
    assert.equal(bill.payment_due_days, null);
    assert.equal(bill.arrival, "2026-11-01", "the arrival date is stored as entered, not the day it was saved");

    const lot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [bill.id]);
    assert.equal(money(lot.effective_cost_per_unit), 112.4, "gross / quantity");
    assert.equal(money(lot.other_charges), 104);

    const lines = (await db.query("SELECT * FROM purchase_charges WHERE purchase_id = $1 ORDER BY id", [bill.id])).rows;
    assert.deepEqual(lines.map((line) => [line.charge_name, money(line.quantity), money(line.rate), money(line.amount), line.manual]), [
      ["Crate", 5, 10, 50, false],
      ["Crate", 2, 12, 24, true],
    ]);
    assert.equal(saved.body.charges.length, 2, "the lines travel in the purchase's sync aggregate");

    const listed = await probe(app, "GET", "/purchases", headers);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const row = listed.body.find((entry) => entry.id === bill.id);
    assert.equal(row.purchase_charges.length, 2, "GET /purchases carries the lines for an edit");
    assert.deepEqual(Object.keys(row.purchase_charges[0]).sort(), [
      "amount", "charge_name", "charge_type_id", "id", "manual", "measure_unit", "measurement", "quantity", "rate", "slab_upto",
    ]);
    assert.equal(money(row.purchase_charges_amount), 74);
  });
});

test("paying a credit bill: a part payment earns nothing, the clearing payment earns 2%, overpaying is refused", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    const billId = saved.body.purchase_id;

    const open = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.deepEqual(open.body.bills.map((bill) => [bill.id, money(bill.open_amount), bill.purchase_date]), [[billId, 1124, "2026-11-01"]]);
    assert.equal(open.body.open_total, 1124);
    assert.equal(open.body.supplier_outstanding, 1124, "the supplier's balance rides along");

    const part = await pay({ purchase_id: billId, amount: 500, payment_date: "2026-11-02", rebate_amount: 99 });
    assert.equal(part.status, 201, JSON.stringify(part.body));
    assert.equal(money(part.body.rebate_amount), 0, "a part payment earns nothing, and the rebate sent is ignored");
    assert.equal(part.body.purchase_id, billId);
    assert.equal(part.body.rebate_days, 1);

    // 624 left; 2% of 1124 = 22.48; 601.52 clears it.
    const over = await pay({ purchase_id: billId, amount: 700, payment_date: "2026-11-03" });
    assert.equal(over.status, 400);
    assert.equal(over.body.code, "PAYMENT_EXCEEDS_BILL");
    assert.equal(over.body.message, "This bill needs only ₹601.52 to clear after the ₹22.48 rebate. Pay that much against the bill, and record the rest without choosing a bill.");

    const clearing = await pay({ purchase_id: billId, amount: 601.52, payment_date: "2026-11-03" });
    assert.equal(clearing.status, 201, JSON.stringify(clearing.body));
    assert.equal(money(clearing.body.rebate_amount), 22.48);
    assert.equal(clearing.body.rebate_days, 2);
    assert.equal(money(clearing.body.rebate_percent), 2);
    assert.equal(clearing.body.rebate_rule_name, "Within 3 Days");
    assert.equal(clearing.body.settles_bill, true);

    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [billId]);
    assert.equal(money(bill.paid_amount), 0, "payments never write the bill's paid amount (it would count twice)");
    assert.equal(money(bill.rebate_amount), 0);

    const summary = await probe(app, "GET", "/supplier-summary?supplier_id=40", headers);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal(money(summary.body.suppliers[0].outstanding_balance), 0, "1124 - 500 - 601.52 - 22.48 rebate");

    const after = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.deepEqual(after.body.bills, []);
    const again = await pay({ purchase_id: billId, amount: 1, payment_date: "2026-11-03" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "BILL_ALREADY_SETTLED");

    const payments = await probe(app, "GET", "/accounts/payments?account_key=SUPPLIER-40", headers);
    assert.equal(payments.status, 200, JSON.stringify(payments.body));
    assert.ok(payments.body.every((row) => row.purchase_id === billId));
    assert.ok(payments.body.every((row) => row.purchase_bill_number === "MT-1"));
  });
});

test("paid late, the clearing payment earns nothing; a general payment is unchanged", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    const late = await pay({ purchase_id: saved.body.purchase_id, amount: 1124, payment_date: "2026-11-20" });
    assert.equal(late.status, 201, JSON.stringify(late.body));
    assert.equal(money(late.body.rebate_amount), 0);
    assert.equal(late.body.rebate_rule_name, null);
    assert.equal(late.body.settles_bill, true);

    // No bill: the manual rebate field, as before.
    const general = await pay({ amount: 100, rebate_amount: 5, payment_date: "2026-11-20" });
    assert.equal(general.status, 201, JSON.stringify(general.body));
    assert.equal(general.body.purchase_id, null);
    assert.equal(money(general.body.rebate_amount), 5);
    const rebateOnBill = await pay({ purchase_id: saved.body.purchase_id, payment_action: "SUPPLIER_REBATE", amount: 5 });
    assert.equal(rebateOnBill.status, 400);
    assert.equal(rebateOnBill.body.code, "BILL_REBATE_IS_AUTOMATIC");
    const stray = await pay({ purchase_id: 999, amount: 5, payment_date: "2026-11-20" });
    assert.equal(stray.status, 404);
    assert.equal(stray.body.code, "BILL_NOT_FOUND");
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payments")).n), 2);
  });
});

test("a bill with a payment against it cannot be edited or cancelled, and the payment keeps its money", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    const billId = saved.body.purchase_id;
    const part = await pay({ purchase_id: billId, amount: 100, payment_date: "2026-11-02" });

    const edit = await callHandler(server.updatePurchaseHandler, {
      params: { id: String(billId) },
      body: { ...creditBill(), product_id: 10, quantity: 10, purchase_rate: 90, reason: "Rate" },
    });
    assert.equal(edit.status, 409);
    assert.equal(edit.body.code, "PURCHASE_HAS_BILL_PAYMENTS");
    const cancel = await callHandler(server.cancelPurchaseHandler, { params: { id: String(billId) }, body: { reason: "Wrong" } });
    assert.equal(cancel.status, 409);
    assert.equal(cancel.body.code, "PURCHASE_HAS_BILL_PAYMENTS");

    const key = `SUPPLIER-${part.body.id}`;
    const moved = await probe(app, "PUT", `/accounts/payments/${key}`, headers, {
      account_key: "SUPPLIER-40", amount: 150, payment_mode: "CASH", payment_date: "2026-11-02", reason: "Typo",
    });
    assert.equal(moved.status, 409);
    assert.equal(moved.body.code, "BILL_PAYMENT_LOCKED");
    const redated = await probe(app, "PUT", `/accounts/payments/${key}`, headers, {
      account_key: "SUPPLIER-40", amount: 100, payment_mode: "CASH", payment_date: "2026-11-01", reason: "Typo",
    });
    assert.equal(redated.status, 409);
    const remarked = await probe(app, "PUT", `/accounts/payments/${key}`, headers, {
      account_key: "SUPPLIER-40", amount: 100, payment_mode: "UPI", payment_date: "2026-11-02", remarks: "via UPI", reason: "Mode",
    });
    assert.equal(remarked.status, 200, JSON.stringify(remarked.body));
    assert.equal(remarked.body.payment_mode, "UPI");
    assert.equal(money(remarked.body.payment_amount), 100);

    // Once the payment is cancelled, the bill can be corrected again.
    const cancelled = await probe(app, "POST", `/accounts/payments/${key}/cancel`, headers, { reason: "Re-enter" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const editAfter = await callHandler(server.updatePurchaseHandler, {
      params: { id: String(billId) },
      body: { ...creditBill(), purchase_charges: undefined, product_id: 10, quantity: 10, purchase_rate: 90, reason: "Rate" },
    });
    assert.equal(editAfter.status, 200, JSON.stringify(editAfter.body));
    // An edit from an app that does not send the lines keeps them and their total: 30 + 74.
    assert.equal(money(editAfter.body.purchase.other_charges), 104);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM purchase_charges WHERE purchase_id = $1", [billId])).n), 2);
  });
});

test("paid now in full within 3 days earns 2%; paid short earns nothing until the rest clears it", async () => {
  await withDatabase(async ({ db }) => {
    // Gross 1020 (no other charges). 2% = 20.40, so 999.60 pays it in full.
    const base = creditBill({ purchase_type: "CASH", payment_mode: "CASH", other_charges: 0, purchase_charges: [], payment_date: "2026-11-03" });
    const full = await callHandler(server.createPurchaseBillHandler, { body: { ...base, paid_amount: 999.6 } });
    assert.equal(full.status, 201, JSON.stringify(full.body));
    const paid = await one(db, "SELECT * FROM purchases WHERE id = $1", [full.body.purchase_id]);
    assert.equal(money(paid.rebate_amount), 20.4);
    assert.equal(money(paid.balance_amount), 0);
    assert.equal(paid.payment_status, "PAID");
    assert.equal(paid.payment_timing, "Within 3 Days");
    assert.equal(paid.payment_due_days, 3);
    const paidLot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [paid.id]);
    assert.equal(money(paidLot.effective_cost_per_unit), 99.96, "a rebate decided now is in the lot's cost");

    const short = await callHandler(server.createPurchaseBillHandler, { body: { ...base, bill_number: "MT-2", paid_amount: 990 } });
    assert.equal(short.status, 201, JSON.stringify(short.body));
    const owed = await one(db, "SELECT * FROM purchases WHERE id = $1", [short.body.purchase_id]);
    assert.equal(money(owed.rebate_amount), 0);
    assert.equal(money(owed.balance_amount), 30);
    assert.equal(owed.payment_timing, "Rebate when paid");
    // 30 open, 20.40 still to earn on 2 Nov: 9.60 clears it.
    const rest = await pay({ purchase_id: owed.id, amount: 9.6, payment_date: "2026-11-02" });
    assert.equal(rest.status, 201, JSON.stringify(rest.body));
    assert.equal(money(rest.body.rebate_amount), 20.4);

    const over = await callHandler(server.createPurchaseBillHandler, { body: { ...base, bill_number: "MT-3", paid_amount: 1000 } });
    assert.equal(over.status, 400, "more than the net after the rebate");
    // The refusal says both figures and the box to change, and carries a code the app can act on.
    assert.equal(over.body.code, "PAID_MORE_THAN_BILL");
    assert.equal(
      over.body.message,
      "Amount paid is \u20b91,000.00 but this bill comes to \u20b9999.60. Change \"Amount paid\" to \u20b9999.60 or less.",
    );
    const badDate = await callHandler(server.createPurchaseBillHandler, { body: { ...base, bill_number: "MT-4", paid_amount: 999.6, payment_date: "03-11-2026" } });
    assert.equal(badDate.status, 400);
    assert.equal(badDate.body.message, "Enter the payment date");
  });
});

test("no mandi tax, no rebate: an exempt bill earns nothing at save, and nothing when it is cleared", async () => {
  await withDatabase(async ({ db }) => {
    // "No mandi tax no rebate" (the owner, 27 Dec 2026). The same credit bill as above with the tick:
    // no mandi tax, so gross is 1000 + 30 other + 74 crates = 1104 and there is no rebate to earn.
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill({ mandi_tax_exempt: true }) });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const billId = saved.body.purchase_id;
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [billId]);
    assert.equal(bill.mandi_tax_exempt, true);
    assert.equal(money(bill.mandi_tax_amount), 0);
    assert.equal(money(bill.gross_amount), 1104);
    assert.equal(money(bill.rebate_amount), 0);
    assert.equal(bill.payment_timing, null, "no \"Rebate when paid\": the payment will not earn one either");

    const open = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.deepEqual(open.body.bills.map((row) => [row.id, money(row.open_amount), row.mandi_tax_exempt]), [[billId, 1104, true]],
      "the tick reaches the Accounts screen");

    // A rebate typed against it is refused, with the message intact.
    const typed = await pay({ purchase_id: billId, amount: 1000, payment_date: "2026-11-02", manual_rebate: 104 });
    assert.equal(typed.status, 400, JSON.stringify(typed.body));
    assert.equal(typed.body.code, "MANDI_TAX_EXEMPT_NO_REBATE");
    assert.equal(typed.body.message, purchaseRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE);

    // A taxed bill of the same shape would have needed 1124 - 22.48 = 1101.52 on 3 Nov; this one
    // needs the whole 1104, and the payment is taken.
    const short = await pay({ purchase_id: billId, amount: 1101.52, payment_date: "2026-11-03" });
    assert.equal(short.status, 201, JSON.stringify(short.body));
    assert.equal(money(short.body.rebate_amount), 0);
    assert.equal(short.body.settles_bill, false, "no rebate makes up the difference");

    const clearing = await pay({ purchase_id: billId, amount: 2.48, payment_date: "2026-11-03" });
    assert.equal(clearing.status, 201, JSON.stringify(clearing.body));
    assert.equal(money(clearing.body.rebate_amount), 0);
    assert.equal(clearing.body.rebate_rule_name, null);
    assert.equal(clearing.body.settles_bill, true);

    const summary = await probe(app, "GET", "/supplier-summary?supplier_id=40", headers);
    assert.equal(money(summary.body.suppliers[0].outstanding_balance), 0, "1104 paid in full, no rebate");
  });
});

test("no mandi tax, no rebate: Paid now on an exempt bill earns nothing, while a taxed one still earns 3%", async () => {
  await withDatabase(async ({ db }) => {
    const base = creditBill({ purchase_type: "CASH", payment_mode: "CASH", other_charges: 0, purchase_charges: [], payment_date: "2026-11-01" });
    // Pinned first without the tick: gross 1020, same day, 3% = 30.60.
    const taxed = await callHandler(server.createPurchaseBillHandler, { body: { ...base, paid_amount: 989.4 } });
    assert.equal(taxed.status, 201, JSON.stringify(taxed.body));
    const taxedBill = await one(db, "SELECT * FROM purchases WHERE id = $1", [taxed.body.purchase_id]);
    assert.equal(money(taxedBill.rebate_amount), 30.6);
    assert.equal(taxedBill.payment_timing, "Same Day");

    // With the tick: gross 1000, no rebate, so the whole 1000 is what pays it.
    const exempt = await callHandler(server.createPurchaseBillHandler, { body: { ...base, bill_number: "MT-X", mandi_tax_exempt: true, paid_amount: 1000 } });
    assert.equal(exempt.status, 201, JSON.stringify(exempt.body));
    const exemptBill = await one(db, "SELECT * FROM purchases WHERE id = $1", [exempt.body.purchase_id]);
    assert.equal(money(exemptBill.gross_amount), 1000);
    assert.equal(money(exemptBill.rebate_amount), 0);
    assert.equal(money(exemptBill.rebate_percent), 0);
    assert.equal(exemptBill.payment_timing, null);
    assert.equal(exemptBill.payment_due_days, null);
    assert.equal(money(exemptBill.balance_amount), 0);
    assert.equal(exemptBill.payment_status, "PAID");
    const lot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [exemptBill.id]);
    assert.equal(money(lot.effective_cost_per_unit), 100, "the lot costs the gross it was billed at");

    // A rebate typed on such a bill is refused outright, not quietly dropped to 0.
    const typed = await callHandler(server.createPurchaseBillHandler, {
      body: { ...base, bill_number: "MT-Y", mandi_tax_exempt: true, paid_amount: 900, manual_rebate_amount: 100 },
    });
    assert.equal(typed.status, 400, JSON.stringify(typed.body));
    assert.equal(typed.body.code, "MANDI_TAX_EXEMPT_NO_REBATE");
    assert.equal(typed.body.message, purchaseRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE);
  });
});

test("crates on a two-fruit bill are shared by value, and the rebate is the bill's to the paisa", async () => {
  await withDatabase(async ({ db }) => {
    // 1000 + 500 basic, mandi 30, crates 6 x 10 = 60 folded in: gross 1590. Paid the same day:
    // 3% = 47.70, so 1542.30 pays it.
    const body = creditBill({
      purchase_type: "CASH", payment_mode: "CASH", payment_date: "2026-11-01", paid_amount: 1542.3,
      other_charges: 0, purchase_charges: [{ charge_type_id: 1, quantity: 6 }],
      items: [
        { product_id: 10, quantity: 10, purchase_rate: 100 },
        { product_id: 11, quantity: 5, purchase_rate: 100 },
      ],
    });
    const saved = await callHandler(server.createPurchaseBillHandler, { body });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(money(bill.other_charges), 60);
    assert.equal(money(bill.gross_amount), 1590);
    assert.equal(money(bill.rebate_amount), 47.7);
    assert.equal(money(bill.rebate_percent), 3);
    const items = (await db.query("SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [bill.id])).rows;
    assert.deepEqual(items.map((item) => money(item.other_charges)), [40, 20], "shared by each fruit's value");
    const rebates = items.reduce((sum, item) => sum + money(item.rebate_amount), 0);
    assert.equal(Math.round(rebates * 100) / 100, 47.7, "the lines add up to the bill");

    const inactive = await callHandler(server.createPurchaseBillHandler, {
      body: { ...body, bill_number: "MT-9", purchase_charges: [{ charge_type_id: 2, quantity: 1 }] },
    });
    assert.equal(inactive.status, 400);
    assert.equal(inactive.body.code, "CHARGE_INACTIVE");

    const arrival = await callHandler(server.createPurchaseBillHandler, {
      body: { ...body, purchase_bill_status: "BILL_PENDING", items: [{ product_id: 10, quantity: 1, expected_purchase_rate: 90, temporary_sale_rate: 120 }] },
    });
    assert.equal(arrival.status, 400, "an arrival has no bill to put crates on");
    assert.equal(arrival.body.code, "PURCHASE_CHARGES_NEED_BILL");
  });
});

test("completing an arrival: crates are billed and the rebate counts from the arrival, not the completion", async () => {
  await withDatabase(async ({ db }) => {
    const arrival = await callHandler(server.createPurchaseBillHandler, {
      body: {
        supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-11-01",
        purchase_charges: [],
        items: [{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 120 }],
      },
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const purchaseId = arrival.body.purchase_id;
    const item = await one(db, "SELECT id FROM purchase_items WHERE purchase_id = $1", [purchaseId]);

    // Completed and paid on the 8th: 7 days after arrival, 1%. Gross 1000 + 20 mandi + 4 crates = 1060.
    const completed = await callHandler(server.completePurchaseBillHandler, {
      params: { id: String(purchaseId) },
      body: {
        supplier_id: 40, branch_id: 1, purchase_type: "CASH", payment_mode: "CASH", purchase_date: "2026-11-08",
        payment_date: "2026-11-08", paid_amount: 1049.4, freight_charges: 0, labour_charges: 0, other_charges: 0,
        purchase_charges: [{ charge_type_id: 1, quantity: 4 }],
        items: [{ purchase_item_id: item.id, purchase_rate: 100 }],
      },
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [purchaseId]);
    assert.equal(money(bill.other_charges), 40);
    assert.equal(money(bill.gross_amount), 1060);
    assert.equal(money(bill.rebate_amount), 10.6, "1% for 7 days from the arrival");
    assert.equal(bill.payment_timing, "Within 7 Days");
    assert.equal(money(bill.balance_amount), 0);
    assert.equal(completed.body.charges.length, 1);
    assert.equal(money((await one(db, "SELECT SUM(amount) AS total FROM purchase_charges WHERE purchase_id = $1", [purchaseId])).total), 40);
  });
});

test("crate pricing: the purchase's typed Other charges number is never read as charge lines", async () => {
  await withDatabase(async ({ db }) => {
    const client = { query: (sql, values) => db.query(sql, values) };
    const none = await server.pricePurchaseCharges(client, { requests: [], companyId: 1 });
    assert.deepEqual(none, { lines: [], amount: 0 });
    const typed = await server.pricePurchaseCharges(client, { requests: [{ charge_type_id: 1, quantity: 3, manual_amount: 7.5 }], companyId: 1 });
    assert.equal(typed.amount, 22.5, "a typed rate is per crate, times the quantity");
    assert.equal(typed.lines[0].manual, true);
  });
});

test("general payments cover the oldest bills first, so a bill already paid that way cannot be paid again", async () => {
  await withDatabase(async () => {
    const first = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    const second = await callHandler(server.createPurchaseBillHandler, {
      body: creditBill({ bill_number: "MT-2", purchase_date: "2026-11-05", purchase_charges: [], other_charges: 0 }),
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));

    // The first bill (1124) paid in full and 100 more, without choosing a bill.
    const general = await pay({ amount: 1224, payment_date: "2026-11-06" });
    assert.equal(general.status, 201, JSON.stringify(general.body));

    const open = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    // Second bill: 1000 + 2% mandi = 1020, 100 of it covered by the general payment.
    assert.deepEqual(open.body.bills.map((bill) => [bill.id, money(bill.open_amount), money(bill.general_paid)]), [
      [second.body.purchase_id, 920, 100],
    ]);
    assert.equal(open.body.open_total, 920);
    assert.equal(open.body.supplier_outstanding, 920);

    const twice = await pay({ purchase_id: first.body.purchase_id, amount: 100, payment_date: "2026-11-06" });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, "BILL_ALREADY_SETTLED");

    // Same day as its arrival: 3% of 1020 = 30.60 off the 920 still open.
    const clearing = await pay({ purchase_id: second.body.purchase_id, amount: 889.4, payment_date: "2026-11-05" });
    assert.equal(clearing.status, 201, JSON.stringify(clearing.body));
    assert.equal(money(clearing.body.rebate_amount), 30.6);
    const summary = await probe(app, "GET", "/supplier-summary?supplier_id=40", headers);
    assert.equal(money(summary.body.suppliers[0].outstanding_balance), 0);
  });
});

test("a slab formula is checked before it is saved, and it decides the bill and the clearing payment", async () => {
  await withDatabase(async ({ db }) => {
    const save = (method, url, body) => probe(app, method, url, headers, { pay_within_days: 0, rebate_percent: 0, active: true, ...body });
    // Refused with the parser's own sentence, and nothing is written.
    const injected = await save("POST", "/settings/rebate-rules", { rule_name: "Bad", formula: "process.exit()" });
    assert.equal(injected.status, 400);
    assert.equal(injected.body.code, "INVALID_REBATE_FORMULA");
    assert.match(injected.body.message, /^"process" is not allowed\./);
    const more = await save("POST", "/settings/rebate-rules", { rule_name: "Bad", formula: "amount + 5" });
    assert.equal(more.status, 400);
    assert.match(more.body.message, /more than the bill/);
    const zero = await save("POST", "/settings/rebate-rules", { rule_name: "Bad", formula: "amount / 0" });
    assert.equal(zero.body.message, "The formula divides by zero.");
    const noAmount = await save("POST", "/settings/rebate-rules", { rule_name: "Bad", formula: "105 / 107" });
    assert.equal(noAmount.status, 400);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM rebate_rules WHERE rule_name = $1", ["Bad"])).n), 0);

    // The seeded Same Day slab (3%) gets the owner's formula; its percent may be 0 with one.
    const sameDay = await one(db, "SELECT id FROM rebate_rules WHERE pay_within_days = 0");
    const url = `/settings/rebate-rules/${sameDay.id}`;
    const put = await save("PUT", url, { rule_name: "Same Day", formula: "amount x 105/107" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.formula, "amount × 105 / 107", "stored the way the app writes it");
    assert.equal(money(put.body.rebate_percent), 0);
    const badPut = await save("PUT", url, { rule_name: "Same Day", formula: "amount ^ 2" });
    assert.equal(badPut.status, 400);
    // An older app's save sends no formula: the slab keeps it.
    const older = await probe(app, "PUT", url, headers, { rule_name: "Same Day", pay_within_days: 0, rebate_percent: 0, active: true });
    assert.equal(older.status, 200, JSON.stringify(older.body));
    assert.equal(older.body.formula, "amount × 105 / 107");
    const added = await save("POST", "/settings/rebate-rules", { rule_name: "Fortnight", pay_within_days: 14, formula: "amount / 1.005" });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.formula, "amount / 1.005");

    // Paid now the same day, two fruits: gross 1530; 1530 x 105 / 107 = 1501.40 to pay, rebate 28.60.
    const body = creditBill({
      purchase_type: "CASH", payment_mode: "CASH", payment_date: "2026-11-01", paid_amount: 1501.4,
      other_charges: 0, purchase_charges: [],
      items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }, { product_id: 11, quantity: 5, purchase_rate: 100 }],
    });
    const saved = await callHandler(server.createPurchaseBillHandler, { body });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(money(bill.gross_amount), 1530);
    assert.equal(money(bill.rebate_amount), 28.6, "not 45.90 (3%)");
    assert.equal(money(bill.net_payable), 1501.4);
    assert.equal(money(bill.balance_amount), 0);
    assert.equal(money(bill.rebate_percent), 1.869, "the effective percent, kept for display");
    assert.equal(bill.rebate_formula, "amount × 105 / 107");
    const items = (await db.query("SELECT rebate_amount FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [bill.id])).rows;
    assert.equal(Math.round(items.reduce((sum, item) => sum + money(item.rebate_amount), 0) * 100) / 100, 28.6, "the lines add up to the bill to the paisa");

    // A credit bill cleared the same day: 1124 x 105 / 107 = 1102.99, rebate 21.01.
    const credit = await callHandler(server.createPurchaseBillHandler, { body: creditBill({ bill_number: "MT-F" }) });
    assert.equal(credit.status, 201, JSON.stringify(credit.body));
    const over = await pay({ purchase_id: credit.body.purchase_id, amount: 1110, payment_date: "2026-11-01" });
    assert.equal(over.status, 400);
    assert.match(over.body.message, /needs only ₹1,102\.99 to clear after the ₹21\.01 rebate/);
    const clearing = await pay({ purchase_id: credit.body.purchase_id, amount: 1102.99, payment_date: "2026-11-01" });
    assert.equal(clearing.status, 201, JSON.stringify(clearing.body));
    assert.equal(money(clearing.body.rebate_amount), 21.01);
    assert.equal(money(clearing.body.rebate_percent), 1.869);
    assert.equal(clearing.body.rebate_formula, "amount × 105 / 107");
    assert.equal(clearing.body.rebate_rule_name, "Same Day");

    // Cleared: blank goes back to the percent, and a later bill earns 3% as before.
    const cleared = await save("PUT", url, { rule_name: "Same Day", rebate_percent: 3, formula: "" });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.formula, null);
    const byPercent = await callHandler(server.createPurchaseBillHandler, {
      body: creditBill({ bill_number: "MT-P", purchase_type: "CASH", payment_mode: "CASH", payment_date: "2026-11-01", paid_amount: 989.4, other_charges: 0, purchase_charges: [] }),
    });
    assert.equal(byPercent.status, 201, JSON.stringify(byPercent.body));
    const percentBill = await one(db, "SELECT * FROM purchases WHERE id = $1", [byPercent.body.purchase_id]);
    assert.equal(money(percentBill.rebate_amount), 30.6, "3% of 1020");
    assert.equal(percentBill.rebate_formula, null);
  });
});

test("a slab formula that cannot be worked out refuses the bill rather than saving it with no rebate", async () => {
  await withDatabase(async ({ db }) => {
    // Only a direct database edit can store one; the route refuses it.
    await db.query("UPDATE rebate_rules SET formula = $1 WHERE pay_within_days = 0", ["amount ** 2"]);
    const body = creditBill({ purchase_type: "CASH", payment_mode: "CASH", payment_date: "2026-11-01", paid_amount: 989.4, other_charges: 0, purchase_charges: [] });
    const refused = await callHandler(server.createPurchaseBillHandler, { body });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /^The rebate formula for "Same Day" cannot be worked out/);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0, "nothing was saved");

    const credit = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    assert.equal(credit.status, 201, "a credit bill needs no rule at completion");
    const payment = await pay({ purchase_id: credit.body.purchase_id, amount: 100, payment_date: "2026-11-01" });
    assert.equal(payment.status, 400);
    assert.equal(payment.body.code, "REBATE_FORMULA_INVALID");
  });
});

/**
 * A lot that came in on a bill is corrected on the bill (11 Dec 2026).
 *
 * The owner: "stock ki count correction bht messy he … ek jagah pr sahi krte he toh b purchases me
 * count vhi ka vhi rhta he." He was right about the cause: `updateInventoryLotHandler`,
 * `addInventoryLotQuantityHandler` and `adjustInventoryLotHandler` all write `inventory_batches` and
 * none of them touches `purchases` or `purchase_items`, so the stock moved and the bill kept the old
 * figure and the old money -- and the bill is what the supplier is paid against.
 *
 * Correct count is refused too, and that took a correction from him. The first version kept it,
 * reasoning that a physical shortage is not a billing error. He answered: "kabhi kabhi jo maal zyda
 * aata he vo return kr dete he" -- his regular case is goods the supplier over-sent, which he
 * returns, and a return must take the money off the bill as well as the stock. There is no
 * purchase-return route in this backend at all, so he had been doing it through Correct count, which
 * left the bill asking him to pay for fruit he had sent back.
 *
 * Two homes, and only two: the bill for a wrong quantity or a return, a waste entry for fruit that
 * spoiled and is still owed for. Opening stock keeps every control -- no bill, no supplier.
 */
test("the stock screen refuses a quantity change on a bill's lot, and names where it belongs", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const lot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [saved.body.purchase_id]);
    const beforeRemaining = Number(lot.remaining_qty);
    const beforePurchase = Number(lot.purchase_qty);

    for (const [name, handler, body] of [
      ["add", server.addInventoryLotQuantityHandler, { quantity: 5 }],
      // A figure that happens to match the lot's own: the refusal must still be a refusal, not an
      // empty body. `billOwnedLotRefusal` answers null when nothing would change, which is right for
      // an edit form and wrong here, where the whole action is a quantity change.
      ["adjust", server.adjustInventoryLotHandler, { physical_quantity: 4, reason: "Counted short" }],
      ["adjust-same", server.adjustInventoryLotHandler, { physical_quantity: 10, reason: "Counted the same" }],
      ["edit", server.updateInventoryLotHandler, { purchase_qty: 99, purchase_rate: Number(lot.purchase_rate), lot_name: "A" }],
    ]) {
      const answer = await callHandler(handler, { params: { lotId: String(lot.id) }, body });
      assert.equal(answer.status, 409, `${name}: ${JSON.stringify(answer.body)}`);
      // The rule and its wording already existed for the edit form (backend/purchaseLotEdit.js);
      // what was missing was asking it on the other two. One code, one message, three callers.
      assert.equal(answer.body.code, "LOT_FROM_PURCHASE_BILL", name);
      assert.equal(Number(answer.body.purchase_id), Number(saved.body.purchase_id), `${name} names the bill`);
      assert.match(answer.body.message, /can only be changed on the bill/, name);
      assert.match(answer.body.message, /Nothing was changed\./, name);
    }

    const after = await one(db, "SELECT * FROM inventory_batches WHERE id = $1", [lot.id]);
    assert.equal(Number(after.remaining_qty), beforeRemaining, "the stock is untouched");
    assert.equal(Number(after.purchase_qty), beforePurchase);
    assert.equal(
      Number((await one(db, "SELECT COUNT(*)::int AS n FROM stock_adjustments", [])).n),
      0,
      "and a refused correction records no adjustment",
    );
  });
});

test("a lot's own fields still save, and opening stock keeps its count correction", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await callHandler(server.createPurchaseBillHandler, { body: creditBill() });
    const lot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [saved.body.purchase_id]);

    // The sale price is the shop's own decision, not the supplier's bill: it still saves on a
    // bill's lot, and nothing of the purchase moves with it.
    const edited = await callHandler(server.updateInventoryLotHandler, {
      params: { lotId: String(lot.id) },
      body: { sale_rate: 180, remarks: "front rack" },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const afterEdit = await one(db, "SELECT * FROM inventory_batches WHERE id = $1", [lot.id]);
    assert.equal(Number(afterEdit.temporary_sale_rate), 180);
    assert.equal(afterEdit.remarks, "front rack");
    assert.equal(Number(afterEdit.purchase_qty), Number(lot.purchase_qty), "the quantity is exactly as it was");
    assert.equal(Number(afterEdit.purchase_rate), Number(lot.purchase_rate), "the cost price is exactly as it was");

    // Opening stock has no bill and no supplier owed, so a count correction is the only home it has.
    await db.query("UPDATE inventory_batches SET stock_source = 'OPENING_STOCK', purchase_id = NULL WHERE id = $1", [lot.id]);
    const adjusted = await callHandler(server.adjustInventoryLotHandler, {
      params: { lotId: String(lot.id) },
      body: { physical_quantity: 3, reason: "Counted the crate" },
    });
    assert.equal(adjusted.status, 200, JSON.stringify(adjusted.body));
    assert.equal(Number((await one(db, "SELECT remaining_qty FROM inventory_batches WHERE id = $1", [lot.id])).remaining_qty), 3);
  });
});
