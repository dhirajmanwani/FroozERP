"use strict";

/**
 * The owner's asks of 3 Dec 2026, against the real schema on PGlite (`initializeDatabase()`'s own
 * SQL, then every registered cloud migration):
 *
 *   A. one payment for a supplier's day of bills: `purchase_ids` on both payment routes, one row per
 *      bill sharing a `payment_group_id`, all or nothing, cancelled together; and the preview
 *      `GET /accounts/supplier-day-bills`;
 *   B. joining same-day bills that are already split (`POST /api/v3/purchases/join-day`): the
 *      joined bill equals the goods entered as one bill, to the paisa, and nothing is deleted;
 *   C. a typed rebate (`manual_rebate_amount` on a bill, `manual_rebate` on a payment): empty is the
 *      automatic rebate as before, a typed one replaces it, only the Owner or an Admin may type one,
 *      and an older app's edit never wipes it.
 *
 * The pure rules (`supplierDayPayment.js`, `planDayBillJoin`, the manual-rebate functions of
 * `purchaseRebate.js`) are pinned first.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const purchaseRebate = require("./purchaseRebate");
const supplierDayPayment = require("./supplierDayPayment");
const purchaseBillJoin = require("./purchaseBillJoin");

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

const RULES = [
  { id: 1, rule_name: "Same Day", pay_within_days: 0, rebate_percent: "3.000", active: true },
  { id: 2, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: "2.000", active: true },
  { id: 3, rule_name: "Within 7 Days", pay_within_days: 7, rebate_percent: "1.000", active: true },
];
const openBill = (extra = {}) => ({
  id: 1, bill_number: null, purchase_date: "2026-12-02", gross_amount: "1020.00", rebate_amount: "0", paid_amount: "0",
  linked_paid: "0", linked_rebate: "0", general_paid: 0, ...extra,
});

test("the rebate box reads empty as automatic and refuses what is not rupees", () => {
  assert.deepEqual(purchaseRebate.readManualRebate(undefined), { given: false, amount: null, error: null });
  assert.deepEqual(purchaseRebate.readManualRebate(" "), { given: false, amount: null, error: null });
  assert.deepEqual(purchaseRebate.readManualRebate("1,250.50"), { given: true, amount: 1250.5, error: null });
  assert.equal(purchaseRebate.readManualRebate("-5").error.code, "INVALID_MANUAL_REBATE");
  assert.equal(purchaseRebate.readManualRebate("five").error.code, "INVALID_MANUAL_REBATE");

  const typed = purchaseRebate.decideManualBillRebate({ grossAmount: 1020, manualAmount: 51 });
  assert.deepEqual([typed.applies, typed.manual, typed.rebateAmount, typed.netPayable, typed.percent, typed.formula], [true, true, 51, 969, 5, null]);
  assert.equal(typed.rule.rule_name, "Manual rebate");
  const high = purchaseRebate.decideManualBillRebate({ grossAmount: 1020, manualAmount: 1020.01 });
  assert.equal(high.error.code, "MANUAL_REBATE_TOO_HIGH");
  assert.equal(high.error.message, "The rebate of ₹1,020.01 is more than this bill of ₹1,020.00. Enter a smaller rebate, or leave the box empty for the automatic rebate.");
});

test("a bill whose rebate was typed gets no automatic rebate on top when its day is paid", () => {
  const plan = supplierDayPayment.planDayBills({
    rules: RULES,
    bills: [openBill({ id: 1, rebate_amount: "10", rebate_manual: true }), openBill({ id: 2 })],
    paymentDate: "2026-12-03",
  });
  assert.deepEqual(plan.lines.map((line) => [line.bill.id, line.openAmount, line.rebateAmount, line.amountToSettle]), [
    [1, 1010, 0, 1010],
    [2, 1020, 20.4, 999.6],
  ]);
});

test("a day's bills paid together: each as if paid alone in full, and only the whole amount is taken", () => {
  const plan = supplierDayPayment.planDayBills({
    rules: RULES,
    bills: [openBill({ id: 1 }), openBill({ id: 2, gross_amount: "2040.00", linked_paid: "40" })],
    paymentDate: "2026-12-03",
  });
  assert.equal(plan.refusal, undefined);
  // 2% of each whole gross; the second bill had 40 paid against it already.
  assert.deepEqual(plan.lines.map((line) => [line.bill.id, line.openAmount, line.rebateAmount, line.amountToSettle, line.days, line.ruleName]), [
    [1, 1020, 20.4, 999.6, 1, "Within 3 Days"],
    [2, 2000, 40.8, 1959.2, 1, "Within 3 Days"],
  ]);
  assert.equal(plan.amountToSettle, 2958.8);
  assert.equal(plan.rebateTotal, 61.2);
  assert.equal(supplierDayPayment.dayPaymentAmountRefusal(plan, 2958.8), null);
  assert.equal(supplierDayPayment.dayPaymentAmountRefusal(plan, 2958.81), null, "within one paisa");
  const short = supplierDayPayment.dayPaymentAmountRefusal(plan, 2000);
  assert.equal(short.code, "DAY_PAYMENT_AMOUNT_MISMATCH");
  assert.equal(short.amount_to_settle, 2958.8);
  assert.equal(short.message, "These 2 bills need ₹2,958.80 to clear (after ₹61.20 rebate). Enter ₹2,958.80, or pay one bill at a time. Paying part of several bills together is not supported.");
  assert.deepEqual(short.bills.map((bill) => [bill.id, bill.amount_to_settle, bill.rebate_amount, bill.rebate_days]), [[1, 999.6, 20.4, 1], [2, 1959.2, 40.8, 1]]);

  const typed = supplierDayPayment.planDayBills({
    rules: RULES, bills: [openBill({ id: 1 }), openBill({ id: 2, gross_amount: "2040.00", linked_paid: "40" })], paymentDate: "2026-12-20", manualRebate: 100,
  });
  assert.deepEqual(typed.lines.map((line) => [line.rebateAmount, line.amountToSettle, line.manual, line.ruleName]), [
    [33.77, 986.23, true, "Manual rebate"],
    [66.23, 1933.77, true, "Manual rebate"],
  ], "shared by what is open, the last taking the paisa");
  assert.equal(typed.amountToSettle, 2920);
  const tooMuch = supplierDayPayment.planDayBills({ rules: RULES, bills: [openBill()], paymentDate: "2026-12-03", manualRebate: 1020.5 });
  assert.equal(tooMuch.refusal.code, "MANUAL_REBATE_TOO_HIGH");

  const bad = supplierDayPayment.planDayBills({ rules: RULES, bills: [openBill(), openBill({ id: 2, purchase_date: "" })], paymentDate: "2026-12-03" });
  assert.equal(bad.refusal.code, "INVALID_PAYMENT_DATE");
  assert.match(bad.refusal.message, /^Bill #2: /);

  assert.deepEqual(supplierDayPayment.readPurchaseIds(["7", 3]), { ids: [3, 7] });
  assert.equal(supplierDayPayment.readPurchaseIds([3, 3]).error.code, "DAY_PAYMENT_BILLS_INVALID");
  assert.equal(supplierDayPayment.readPurchaseIds([0]).error.code, "DAY_PAYMENT_BILLS_INVALID");
  assert.equal(supplierDayPayment.readPurchaseIds("3,4").error.code, "DAY_PAYMENT_BILLS_INVALID");
});

test("no mandi tax, no rebate: an exempt bill in the day's payment earns nothing, and a typed rebate is refused", () => {
  // Pinned without the tick first, so a regression shows as a changed number.
  const taxed = supplierDayPayment.planDayBills({
    rules: RULES, bills: [openBill({ id: 1 }), openBill({ id: 2 })], paymentDate: "2026-12-03",
  });
  assert.deepEqual(taxed.lines.map((line) => [line.bill.id, line.rebateAmount, line.amountToSettle]), [
    [1, 20.4, 999.6],
    [2, 20.4, 999.6],
  ]);

  // The same day with the second bill billed without mandi tax: it is paid in full and earns nothing.
  const plan = supplierDayPayment.planDayBills({
    rules: RULES,
    bills: [openBill({ id: 1 }), openBill({ id: 2, mandi_tax_exempt: true })],
    paymentDate: "2026-12-03",
  });
  assert.equal(plan.refusal, undefined, "the payment itself is still taken");
  assert.deepEqual(plan.lines.map((line) => [line.bill.id, line.openAmount, line.rebateAmount, line.amountToSettle, line.ruleName]), [
    [1, 1020, 20.4, 999.6, "Within 3 Days"],
    [2, 1020, 0, 1020, null],
  ]);
  assert.equal(plan.rebateTotal, 20.4);
  assert.equal(plan.amountToSettle, 2019.6);

  // A typed total rebate may not be shared onto an exempt bill: the whole day payment is refused,
  // naming the bill, rather than the exempt bill quietly taking a share or a share of zero.
  const typed = supplierDayPayment.planDayBills({
    rules: [],
    bills: [openBill({ id: 1 }), openBill({ id: 2, bill_number: "B-7", mandi_tax_exempt: true })],
    paymentDate: "2026-12-03",
    manualRebate: 100,
  });
  assert.equal(typed.refusal.status, 400);
  assert.equal(typed.refusal.code, "MANDI_TAX_EXEMPT_NO_REBATE");
  assert.equal(typed.refusal.purchase_id, 2);
  assert.equal(typed.refusal.message, `Bill #2 (B-7): ${purchaseRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE}`);

  // A typed rebate of 0 is how the screen measures what is open: it is not refused.
  const zero = supplierDayPayment.planDayBills({
    rules: [], bills: [openBill({ id: 2, mandi_tax_exempt: true })], paymentDate: "2026-12-03", manualRebate: 0,
  });
  assert.equal(zero.refusal, undefined);
  assert.deepEqual(zero.lines.map((line) => [line.openAmount, line.rebateAmount, line.amountToSettle]), [[1020, 0, 1020]]);
});

test("joining a day's bills: the oldest open bill takes the others that a new entry could join", () => {
  const day = (extra) => ({
    company_id: 1, branch_id: 1, supplier_id: 40, purchase_date: "2026-12-02", purchase_status: "ACTIVE",
    purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT", paid_amount: "0", active_bill_payments: 0, bill_number: null, ...extra,
  });
  const plan = purchaseBillJoin.planDayBillJoin([
    day({ id: 5, active_bill_payments: 1 }),
    day({ id: 6 }),
    day({ id: 7, bill_number: "N-1" }),
    day({ id: 8, bill_number: "N-2" }),
    day({ id: 9 }),
    day({ id: 10, purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" }),
  ]);
  assert.equal(plan.target.id, 6, "the oldest open bill; #5 has a payment against it");
  assert.deepEqual(plan.absorbed.map((bill) => bill.id), [7, 9], "N-2 differs from N-1, taken first");
  assert.deepEqual(plan.leftOut.map(({ bill, reason }) => [bill.id, reason]), [[5, "PAID"], [8, "BILL_NUMBER_DIFFERS"], [10, "STATUS_DIFFERS"]]);
  assert.equal(
    purchaseBillJoin.dayJoinLeftOutMessage({ reason: "STATUS_DIFFERS", bill: day({ id: 10, purchase_bill_status: "BILL_PENDING" }), target: { id: 6 } }),
    "Bill #10 is a stock arrival still waiting for its bill, so it was not joined to bill #6. Complete it in Bills first.",
  );
  assert.equal(purchaseBillJoin.dayJoinLeftOutMessage({ reason: "PAID", bill: { id: 5 } }), "Bill #5 already has money paid on it, so it stays a separate bill.");

  // Arrivals join arrivals when they are what the day has to join.
  const arrivals = purchaseBillJoin.planDayBillJoin([
    day({ id: 1 }),
    day({ id: 2, purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" }),
    day({ id: 3, purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" }),
  ]);
  assert.equal(arrivals.target.id, 2);
  assert.deepEqual(arrivals.absorbed.map((bill) => bill.id), [3]);
  assert.deepEqual(purchaseBillJoin.planDayBillJoin([day({ id: 1 })]).absorbed, []);
});

// ---------------------------------------------------------------------------------------------
// The whole path, on PGlite
// ---------------------------------------------------------------------------------------------

const { loadServerApp, probe, setQueryResponder, clearQueryResponder, setConnectionResponder, clearConnectionResponder } = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const server = require("./server");
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const tokenFor = (userId, role) => issueDeviceSession({ userId, deviceId: "FZDEV-DAY-BILLS", companyId: 1, branchId: 1, role, secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${tokenFor(1, "Owner")}`, "content-type": "application/json" };
const PURCHASER_ID = 5;
const purchaserHeaders = { authorization: `Bearer ${tokenFor(PURCHASER_ID, "Purchase Manager")}`, "content-type": "application/json" };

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
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150), (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 120), (12, 'Kiwi', 'KG', 'LOCAL', 1, TRUE, 300);
  INSERT INTO charge_types (id, company_id, charge_name, basis, measure_unit, flat_rate, active) VALUES
    (1, 1, 'Crate', 'FLAT', 'crate', 10, TRUE);
  INSERT INTO users (id, full_name, username, password_hash, role_id, branch_id, active)
    SELECT ${PURCHASER_ID}, 'Purchase staff', 'purchaser', 'scrypt$not-a-real-hash', id, 1, TRUE FROM roles WHERE role_name = 'Purchase Manager';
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
const call = async (handler, { body = {}, params = {}, userId = 1 } = {}) => {
  let statusCode = 200;
  let payload;
  const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
  operationCounter += 1;
  await handler({
    auth: { userId, branchId: 1, companyId: 1 },
    body: { idempotency_key: `day-bills-test-${operationCounter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};
const save = (body, userId) => call(server.createPurchaseBillHandler, { body, userId });
const joinDay = (body) => call(server.joinDayBillsHandler, { body: { branch_id: 1, ...body } });

const credit = (extra = {}) => ({
  supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT", purchase_date: "2026-12-02",
  freight_charges: 0, labour_charges: 0, other_charges: 0, paid_amount: 0, payment_date: null, purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
  ...extra,
});

const one = async (db, sql, values = []) => (await db.query(sql, values)).rows[0];
const all = async (db, sql, values = []) => (await db.query(sql, values)).rows;
const money = (value) => Number(value);

/**
 * Two bills from Neeraj on one day, split as they were before one-bill-per-day: the first is paid
 * against in Accounts while the second is saved, and that payment is then cancelled.
 */
const splitDay = async (db, first = credit(), second = credit({ items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] })) => {
  const a = await save(first);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  await db.query(
    "INSERT INTO supplier_payments (supplier_id, purchase_id, payment_amount, payment_mode, payment_date, branch_id) VALUES (40, $1, 1, 'CASH', '2026-12-02', 1)",
    [a.body.purchase_id]
  );
  const b = await save(second);
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal(b.body.joined_existing_bill, false);
  await db.query("UPDATE supplier_payments SET cancelled = TRUE WHERE purchase_id = $1", [a.body.purchase_id]);
  return [a.body.purchase_id, b.body.purchase_id];
};

const pay = (body, as = headers) => probe(app, "POST", "/accounts/payments", as, {
  account_key: "SUPPLIER-40", payment_action: "PAY_SUPPLIER", payment_mode: "CASH", ...body,
});
const outstanding = async () => {
  const summary = await probe(app, "GET", "/supplier-summary?supplier_id=40", headers);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  return money(summary.body.suppliers[0].outstanding_balance);
};

test("A: a day's two bills are previewed and paid with one payment, and cancelled together", async () => {
  await withDatabase(async ({ db }) => {
    const [first, second] = await splitDay(db);
    // Apple 1000 + Mango 1000, each with 2% mandi: 1020 a bill; paid the next day, 2% rebate each.
    const preview = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-03", headers);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.bills.map((bill) => [bill.id, bill.open_amount, bill.amount_to_settle, bill.rebate_amount, bill.rebate_days]), [
      [first, 1020, 999.6, 20.4, 1],
      [second, 1020, 999.6, 20.4, 1],
    ]);
    assert.deepEqual([preview.body.bill_count, preview.body.open_total, preview.body.amount_to_settle, preview.body.rebate_total], [2, 2040, 1999.2, 40.8]);
    const otherDay = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-01", headers);
    assert.equal(otherDay.status, 200);
    assert.deepEqual(otherDay.body.bills, []);
    const badDay = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=yesterday", headers);
    assert.equal(badDay.body.code, "INVALID_PURCHASE_DATE");

    const short = await pay({ purchase_ids: [second, first], amount: 1500, payment_date: "2026-12-03" });
    assert.equal(short.status, 400);
    assert.equal(short.body.code, "DAY_PAYMENT_AMOUNT_MISMATCH");
    assert.equal(short.body.amount_to_settle, 1999.2);
    assert.match(short.body.message, /^These 2 bills need ₹1,999\.20 to clear \(after ₹40\.80 rebate\)\. Enter ₹1,999\.20, or pay one bill at a time\./);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payments WHERE cancelled IS NOT TRUE")).n), 0, "nothing written");

    const both = await pay({ purchase_ids: [second, first], amount: 1999.2, payment_date: "2026-12-03", reference_number: "UPI-9" });
    assert.equal(both.status, 201, JSON.stringify(both.body));
    assert.ok(both.body.payment_group_id);
    assert.deepEqual([both.body.total_paid, both.body.total_rebate], [1999.2, 40.8]);
    assert.deepEqual(both.body.payments.map((row) => [row.purchase_id, money(row.payment_amount), money(row.rebate_amount), row.rebate_rule_name, row.payment_group_id, row.reference_number]), [
      [first, 999.6, 20.4, "Within 3 Days", both.body.payment_group_id, "UPI-9"],
      [second, 999.6, 20.4, "Within 3 Days", both.body.payment_group_id, "UPI-9"],
    ]);
    assert.equal(await outstanding(), 0, "2040 - 1999.20 paid - 40.80 rebate");
    const open = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.deepEqual(open.body.bills, []);
    const again = await pay({ purchase_ids: [first, second], amount: 1, payment_date: "2026-12-03" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "BILL_ALREADY_SETTLED");

    const listed = await probe(app, "GET", "/accounts/payments?account_key=SUPPLIER-40", headers);
    const active = listed.body.filter((row) => !row.cancelled);
    assert.equal(active.length, 2);
    assert.ok(active.every((row) => row.payment_group_id === both.body.payment_group_id && row.rebate_manual === false));

    // Each row keeps the bill-payment edit lock; cancelling one cancels the whole payment.
    const locked = await probe(app, "PUT", `/accounts/payments/SUPPLIER-${both.body.payments[0].id}`, headers, {
      account_key: "SUPPLIER-40", payment_amount: 500, payment_mode: "CASH", payment_date: "2026-12-03", reason: "x",
    });
    assert.equal(locked.body.code, "BILL_PAYMENT_LOCKED");
    const cancelled = await probe(app, "POST", `/accounts/payments/SUPPLIER-${both.body.payments[1].id}/cancel`, headers, { reason: "Wrong day" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.group_cancelled.length, 2);
    assert.equal(cancelled.body.payment.id, both.body.payments[1].id);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payments WHERE cancelled IS NOT TRUE")).n), 0);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payment_audit WHERE action = 'CANCEL'")).n), 2);
    assert.equal(await outstanding(), 2040);

    // The older route takes the same request, and its cancel also takes the group.
    const older = await probe(app, "POST", "/supplier-payments", headers, {
      supplier_id: 40, purchase_ids: [first, second], payment_amount: 1999.2, rebate_amount: 0, payment_mode: "CASH", payment_date: "2026-12-03",
    });
    assert.equal(older.status, 201, JSON.stringify(older.body));
    const olderCancel = await probe(app, "POST", `/supplier-payments/${older.body.payments[0].id}/cancel`, headers, { reason: "Again" });
    assert.equal(olderCancel.status, 200, JSON.stringify(olderCancel.body));
    assert.equal(olderCancel.body.group_cancelled.length, 2);

    // One id is a single-bill payment, exactly as before.
    const single = await pay({ purchase_ids: [first], amount: 999.6, payment_date: "2026-12-03" });
    assert.equal(single.status, 201, JSON.stringify(single.body));
    assert.equal(single.body.payment_group_id, null);
    assert.equal(money(single.body.rebate_amount), 20.4);
    const both2 = await pay({ purchase_id: first, purchase_ids: [first, second], amount: 1 });
    assert.equal(both2.body.code, "DAY_PAYMENT_BILLS_INVALID");
  });
});

test("no mandi tax, no rebate: an exempt bill in a day's payment is paid in full and earns nothing", async () => {
  await withDatabase(async ({ db }) => {
    // Apple 1000 + 2% mandi = 1020; Mango 1000 with the tick = 1000 and no rebate to earn.
    const [first, second] = await splitDay(db, credit(), credit({
      items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }], mandi_tax_exempt: true,
    }));
    const preview = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-03", headers);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.bills.map((bill) => [bill.id, bill.open_amount, bill.amount_to_settle, bill.rebate_amount, bill.rebate_rule_name]), [
      [first, 1020, 999.6, 20.4, "Within 3 Days"],
      [second, 1000, 1000, 0, null],
    ]);
    assert.deepEqual([preview.body.amount_to_settle, preview.body.rebate_total], [1999.6, 20.4]);

    // A typed total rebate may not be shared onto the exempt bill: the whole day payment is refused.
    const typed = await pay({ purchase_ids: [first, second], amount: 1900, payment_date: "2026-12-03", manual_rebate: 100 });
    assert.equal(typed.status, 400, JSON.stringify(typed.body));
    assert.equal(typed.body.code, "MANDI_TAX_EXEMPT_NO_REBATE");
    assert.equal(typed.body.purchase_id, second);
    assert.equal(typed.body.message, `Bill #${second}: ${purchaseRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE}`);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payments WHERE cancelled IS NOT TRUE")).n), 0, "nothing written");

    const both = await pay({ purchase_ids: [first, second], amount: 1999.6, payment_date: "2026-12-03" });
    assert.equal(both.status, 201, JSON.stringify(both.body));
    assert.deepEqual([both.body.total_paid, both.body.total_rebate], [1999.6, 20.4]);
    assert.deepEqual(both.body.payments.map((row) => [row.purchase_id, money(row.payment_amount), money(row.rebate_amount), row.rebate_rule_name]), [
      [first, 999.6, 20.4, "Within 3 Days"],
      [second, 1000, 0, null],
    ]);
    assert.equal(await outstanding(), 0, "2020 - 1999.60 paid - 20.40 rebate");
  });
});

test("A: a bill of the group that is cancelled, pending or another supplier's refuses the whole payment", async () => {
  await withDatabase(async ({ db }) => {
    const [first, second] = await splitDay(db);
    await db.query("UPDATE purchases SET purchase_status = 'CANCELLED' WHERE id = $1", [second]);
    const refused = await pay({ purchase_ids: [first, second], amount: 1999.2, payment_date: "2026-12-03" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "BILL_CANCELLED");
    assert.equal(refused.body.purchase_id, second);
    const stray = await pay({ purchase_ids: [first, 999], amount: 1999.2, payment_date: "2026-12-03" });
    assert.equal(stray.status, 404);
    assert.equal(stray.body.code, "BILL_NOT_FOUND");
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM supplier_payments WHERE cancelled IS NOT TRUE")).n), 0);
  });
});

/** The same goods as `splitDay`'s two bills with charges, entered as one bill. */
const FIRST = credit({ freight_charges: 50, other_charges: 5, purchase_charges: [{ charge_type_id: 1, quantity: 3 }] });
const SECOND = credit({
  labour_charges: 20, other_charges: 7, purchase_charges: [{ charge_type_id: 1, quantity: 2, manual_amount: 12 }],
  items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }],
});
const AT_ONCE = credit({
  freight_charges: 50, labour_charges: 20, other_charges: 12,
  purchase_charges: [{ charge_type_id: 1, quantity: 3 }, { charge_type_id: 1, quantity: 2, manual_amount: 12 }],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }, { product_id: 11, quantity: 4, purchase_rate: 250 }],
});
const HEADER = ["basic_amount", "mandi_tax_amount", "freight_charges", "labour_charges", "other_charges", "gross_amount", "rebate_amount", "net_payable", "balance_amount", "effective_cost_per_unit", "payment_status"];
const headerOf = (row) => Object.fromEntries(HEADER.map((key) => [key, /^-?\d/.test(String(row[key])) ? Number(row[key]) : row[key]]));
const LOT = ["product_id", "purchase_qty", "remaining_qty", "effective_cost_per_unit", "freight_charges", "labour_charges", "other_charges", "gross_amount", "net_payable"];
const lotsOf = (rows) => rows.map((row) => Object.fromEntries(LOT.map((key) => [key, Number(row[key])])));

test("B: a day's split bills are joined into the oldest, equal to the goods entered as one bill", async () => {
  const reference = await withDatabase(async ({ db }) => {
    const saved = await save(AT_ONCE);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    return {
      header: headerOf(await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id])),
      lots: lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [saved.body.purchase_id])),
    };
  });

  await withDatabase(async ({ db }) => {
    const [first, second] = await splitDay(db, FIRST, SECOND);
    const lotIds = (await all(db, "SELECT id FROM inventory_batches ORDER BY id")).map((row) => row.id);
    assert.equal(await outstanding(), reference.header.net_payable, "two bills owe what the one bill would");

    const joined = await joinDay({ supplier_id: 40, purchase_date: "2026-12-02", reason: "Neeraj sends one bill a day" });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.purchase_id, first, "the oldest bill");
    assert.deepEqual(joined.body.joined_bill_ids, [second]);
    assert.deepEqual(joined.body.left_out, []);
    assert.equal(joined.body.items.length, 2);
    assert.equal(joined.body.charges.length, 2, "the crate lines of both bills");

    assert.deepEqual(headerOf(await one(db, "SELECT * FROM purchases WHERE id = $1", [first])), reference.header);
    assert.deepEqual(lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [first])), reference.lots);
    assert.deepEqual((await all(db, "SELECT id FROM inventory_batches ORDER BY id")).map((row) => row.id), lotIds, "no lot made or removed");
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM purchase_items WHERE purchase_id = $1", [first])).n), 2);

    const absorbed = await one(db, "SELECT * FROM purchases WHERE id = $1", [second]);
    assert.equal(absorbed.purchase_status, "CANCELLED");
    assert.equal(absorbed.cancellation_reason, `Joined into bill #${first}`);
    assert.equal(money(absorbed.balance_amount), 0);
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM purchase_items WHERE purchase_id = $1", [second])).n), 0);
    assert.equal(await outstanding(), reference.header.net_payable, "counted once, not twice and not lost");
    const stock = await all(db, "SELECT COUNT(*) AS n FROM stock_transactions");
    assert.equal(money(stock[0].n), 2, "stock did not move");

    const trail = await all(db, "SELECT purchase_id, action FROM purchase_audit_trail WHERE action IN ('JOINED_BILLS', 'JOINED_INTO') ORDER BY id");
    assert.deepEqual(trail.map((row) => [row.purchase_id, row.action]), [[second, "JOINED_INTO"], [first, "JOINED_BILLS"]]);

    // The joined bill is one bill to pay; a second join has nothing to do.
    const preview = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-02", headers);
    assert.deepEqual(preview.body.bills.map((bill) => bill.id), [first]);
    const nothing = await joinDay({ supplier_id: 40, purchase_date: "2026-12-02" });
    assert.equal(nothing.status, 409);
    assert.equal(nothing.body.code, "NOTHING_TO_JOIN");
    assert.match(nothing.body.message, /^There is nothing to join: this supplier has fewer than two open bills of the same kind on 2 Dec 2026 at this shop\.$/);
  });
});

test("B: a paid bill or another supplier bill number stays apart and is named; a non-manager is refused", async () => {
  await withDatabase(async ({ db }) => {
    const [first, second] = await splitDay(db, credit({ bill_number: "N-1" }), credit({ bill_number: "N-2", items: [{ product_id: 11, quantity: 1, purchase_rate: 250 }] }));
    const third = await save(credit({ purchase_type: "CASH", payment_mode: "CASH", paid_amount: 100, payment_date: "2026-12-02", items: [{ product_id: 12, quantity: 1, purchase_rate: 300 }] }));
    assert.equal(third.status, 201, JSON.stringify(third.body));
    const refused = await joinDay({ supplier_id: 40, purchase_date: "2026-12-02" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "NOTHING_TO_JOIN");
    assert.deepEqual(refused.body.left_out.map((row) => [row.id, row.reason]), [[second, "BILL_NUMBER_DIFFERS"], [third.body.purchase_id, "PAID"]]);
    assert.equal(refused.body.left_out[0].message, `Bill #${second} has a different supplier bill number (N-2), so it stays a separate bill.`);
    assert.equal((await one(db, "SELECT purchase_status FROM purchases WHERE id = $1", [first])).purchase_status, "ACTIVE");

    const staff = await call(server.joinDayBillsHandler, { body: { branch_id: 1, supplier_id: 40, purchase_date: "2026-12-02" }, userId: PURCHASER_ID });
    assert.equal(staff.status, 403);
    assert.equal(staff.body.code, "PURCHASE_JOIN_NOT_ALLOWED");
  });
});

test("B: stock arrivals of a day are joined with their provisional header worked out again", async () => {
  await withDatabase(async ({ db }) => {
    const arrival = (items) => save({ supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02", purchase_charges: [], items });
    const a = await arrival([{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 120 }]);
    await db.query("UPDATE purchases SET purchase_status = 'CANCELLED' WHERE id = $1", [a.body.purchase_id]);
    const b = await arrival([{ product_id: 11, quantity: 30, expected_purchase_rate: 70, temporary_sale_rate: 120 }]);
    await db.query("UPDATE purchases SET purchase_status = 'ACTIVE' WHERE id = $1", [a.body.purchase_id]);
    assert.notEqual(a.body.purchase_id, b.body.purchase_id, "split as before");
    const joined = await joinDay({ supplier_id: 40, purchase_date: "2026-12-02" });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.purchase_id, a.body.purchase_id);
    const header = await one(db, "SELECT * FROM purchases WHERE id = $1", [a.body.purchase_id]);
    assert.equal(money(header.expected_purchase_rate), 75, "(10 x 90 + 30 x 70) / 40");
    assert.equal(header.purchase_bill_status, "BILL_PENDING");
    assert.equal(money((await one(db, "SELECT COUNT(*) AS n FROM inventory_batches WHERE purchase_id = $1 AND purchase_bill_status = 'BILL_PENDING'", [header.id])).n), 2);
  });
});

test("C: a typed rebate on a bill replaces the automatic one, survives an older app's edit, and an empty box restores automatic", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await save(credit({ manual_rebate_amount: "51" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;
    let bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual(
      [money(bill.gross_amount), money(bill.rebate_amount), money(bill.net_payable), money(bill.rebate_percent), bill.rebate_manual, bill.payment_timing, bill.rebate_rule_id, bill.payment_due_days],
      [1020, 51, 969, 5, true, "Manual rebate", null, null],
    );
    const lot = await one(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1", [id]);
    assert.equal(money(lot.effective_cost_per_unit), 96.9, "the lot is costed net of the typed rebate");
    assert.equal(await outstanding(), 969);

    // A later automatic payment: the rule gives 2% = 20.40, less the 51 already on the bill = nothing more.
    const open = await probe(app, "GET", "/accounts/supplier-open-bills?account_key=SUPPLIER-40", headers);
    assert.equal(money(open.body.bills[0].open_amount), 969);

    // An edit from an app without the box keeps it; one that empties the box goes back to automatic.
    const edit = (extra) => call(server.updatePurchaseHandler, {
      params: { id: String(id) },
      body: { ...credit(), product_id: 10, quantity: 10, purchase_rate: 100, reason: "Rate checked", ...extra },
    });
    const kept = await edit({});
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual([money(bill.rebate_amount), bill.rebate_manual], [51, true]);
    const changed = await edit({ manual_rebate_amount: 60 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(money((await one(db, "SELECT rebate_amount FROM purchases WHERE id = $1", [id])).rebate_amount), 60);
    const tooHigh = await edit({ manual_rebate_amount: 5000 });
    assert.equal(tooHigh.status, 400);
    assert.equal(tooHigh.body.code, "MANUAL_REBATE_TOO_HIGH");
    const automatic = await edit({ manual_rebate_amount: "" });
    assert.equal(automatic.status, 200, JSON.stringify(automatic.body));
    bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual([money(bill.rebate_amount), bill.rebate_manual, bill.payment_timing], [0, false, "Rebate when paid"]);
  });
});

test("C: a typed rebate is kept through a line edit and a joined entry; the entry's own typed rebate is the new total", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await save(credit({ manual_rebate_amount: 30 }));
    const id = saved.body.purchase_id;
    const joined = await save(credit({ items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    assert.equal(joined.body.joined_existing_bill, true);
    let bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual([money(bill.gross_amount), money(bill.rebate_amount), bill.rebate_manual], [2040, 30, true], "the typed rebate stays as typed");

    const items = await all(db, "SELECT id FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    const lines = (extra) => call(server.editPurchaseBillLinesHandler, {
      params: { id: String(id) },
      body: { ...credit(), reason: "Checked", items: items.map((item) => ({ purchase_item_id: item.id, purchase_rate: item.id === items[0].id ? 100 : 250 })), ...extra },
    });
    const kept = await lines({});
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual([money(bill.rebate_amount), bill.rebate_manual], [30, true]);
    const lineRebates = await all(db, "SELECT rebate_amount FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    assert.deepEqual(lineRebates.map((row) => money(row.rebate_amount)), [15, 15], "shared by each fruit's gross");

    const retyped = await save(credit({ manual_rebate_amount: 80, items: [{ product_id: 12, quantity: 1, purchase_rate: 300 }] }));
    assert.equal(retyped.body.joined_existing_bill, true);
    assert.equal(money((await one(db, "SELECT rebate_amount FROM purchases WHERE id = $1", [id])).rebate_amount), 80);

    const cleared = await lines({ manual_rebate_amount: "", items: (await all(db, "SELECT id, purchase_rate FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id])).map((item) => ({ purchase_item_id: item.id, purchase_rate: item.purchase_rate })) });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.deepEqual([money((await one(db, "SELECT rebate_amount FROM purchases WHERE id = $1", [id])).rebate_amount)], [0]);
  });
});

test("C: Paid now with a typed rebate applies whatever the days; bad, arrival and staff rebates are refused", async () => {
  await withDatabase(async ({ db }) => {
    const late = await save(credit({ purchase_type: "CASH", payment_mode: "CASH", paid_amount: 1000, payment_date: "2026-12-30", manual_rebate_amount: 20 }));
    assert.equal(late.status, 201, JSON.stringify(late.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [late.body.purchase_id]);
    assert.deepEqual([money(bill.rebate_amount), money(bill.net_payable), money(bill.balance_amount), bill.payment_status], [20, 1000, 0, "PAID"]);
    const overpaid = await save(credit({ purchase_type: "CASH", payment_mode: "CASH", paid_amount: 1010, payment_date: "2026-12-02", manual_rebate_amount: 20 }));
    assert.equal(overpaid.status, 400, "paid more than the bill after the typed rebate");

    const bad = await save(credit({ manual_rebate_amount: "abc" }));
    assert.deepEqual([bad.status, bad.body.code], [400, "INVALID_MANUAL_REBATE"]);
    const high = await save(credit({ manual_rebate_amount: 2000 }));
    assert.deepEqual([high.status, high.body.code], [400, "MANUAL_REBATE_TOO_HIGH"]);
    const arrival = await save({ supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02", manual_rebate_amount: 5, items: [{ product_id: 10, quantity: 1, expected_purchase_rate: 90, temporary_sale_rate: 120 }] });
    assert.deepEqual([arrival.status, arrival.body.code], [400, "MANUAL_REBATE_NEEDS_BILL"]);
    const staff = await save(credit({ manual_rebate_amount: 5 }), PURCHASER_ID);
    assert.deepEqual([staff.status, staff.body.code], [403, "MANUAL_REBATE_NOT_ALLOWED"]);
    const staffAutomatic = await save(credit({ manual_rebate_amount: "" }), PURCHASER_ID);
    assert.equal(staffAutomatic.status, 201, "an empty box is the automatic rebate, which anyone may save");
  });
});

test("C: a typed rebate on a payment against a bill, and shared over a day's bills", async () => {
  await withDatabase(async ({ db }) => {
    const [first, second] = await splitDay(db, credit({ bill_number: "N-1" }), credit({ bill_number: "N-2", items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    const over = await pay({ purchase_id: first, amount: 1000, manual_rebate: 25, payment_date: "2026-12-20" });
    assert.equal(over.status, 400);
    assert.equal(over.body.code, "PAYMENT_EXCEEDS_BILL");
    assert.equal(over.body.message, "This bill has only ₹1,020.00 open, and ₹1,000.00 paid with a ₹25.00 rebate is more than that. Pay ₹995.00 with this rebate, or record the rest without choosing a bill.");

    const staff = await pay({ purchase_id: first, amount: 995, manual_rebate: 25, payment_date: "2026-12-20" }, purchaserHeaders);
    assert.equal(staff.status, 403, JSON.stringify(staff.body));
    assert.equal(staff.body.code, "MANUAL_REBATE_NOT_ALLOWED");
    const staffAutomatic = await pay({ purchase_id: first, amount: 1, manual_rebate: " ", payment_date: "2026-12-20" }, purchaserHeaders);
    assert.equal(staffAutomatic.status, 201, JSON.stringify(staffAutomatic.body));
    await db.query("UPDATE supplier_payments SET cancelled = TRUE WHERE id = $1", [staffAutomatic.body.id]);

    // 18 days late: the automatic rule gives nothing; the owner types 25 anyway.
    const typed = await pay({ purchase_id: first, amount: 995, manual_rebate: "25", payment_date: "2026-12-20" });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    assert.deepEqual(
      [money(typed.body.rebate_amount), typed.body.rebate_manual, typed.body.rebate_rule_name, typed.body.settles_bill, typed.body.rebate_days, typed.body.open_amount_after],
      [25, true, "Manual rebate", true, 18, 0],
    );
    const noBill = await pay({ amount: 10, manual_rebate: 5, payment_date: "2026-12-20" });
    assert.equal(noBill.body.code, "MANUAL_REBATE_NEEDS_BILL");
    const unreadable = await pay({ purchase_id: second, amount: 10, manual_rebate: "-1", payment_date: "2026-12-20" });
    assert.equal(unreadable.body.code, "INVALID_MANUAL_REBATE");

    // A day of three bills paid together with a typed 30, shared by what is open on each.
    await db.query("UPDATE supplier_payments SET cancelled = TRUE WHERE id = $1", [typed.body.id]);
    const third = await save(credit({ bill_number: "X-9", items: [{ product_id: 12, quantity: 2, purchase_rate: 255 }] }));
    assert.equal(third.body.joined_existing_bill, false, "another supplier bill number");
    const ids = [first, second, third.body.purchase_id];
    const preview = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-20&manual_rebate=30", headers);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    // 30 x 1020 / 2560.20 = 11.95 each for the first two; the last takes the paisa left, 6.10.
    assert.deepEqual(preview.body.bills.map((bill) => [bill.id, bill.open_amount, bill.rebate_amount, bill.amount_to_settle, bill.rebate_manual]), [
      [first, 1020, 11.95, 1008.05, true],
      [second, 1020, 11.95, 1008.05, true],
      [third.body.purchase_id, 520.2, 6.1, 514.1, true],
    ]);
    assert.equal(preview.body.amount_to_settle, 2530.2);
    const group = await pay({ purchase_ids: ids, amount: preview.body.amount_to_settle, manual_rebate: 30, payment_date: "2026-12-20" });
    assert.equal(group.status, 201, JSON.stringify(group.body));
    assert.equal(group.body.total_rebate, 30);
    assert.ok(group.body.payments.every((row) => row.rebate_manual === true && row.rebate_rule_name === "Manual rebate"));
    assert.equal(await outstanding(), 0);
    const staffGroup = await pay({ purchase_ids: ids, amount: 1, manual_rebate: 30 }, purchaserHeaders);
    assert.equal(staffGroup.body.code, "MANUAL_REBATE_NOT_ALLOWED");
  });
});

test("C: after a typed rebate on a part payment, the payment that clears the bill adds no automatic rebate", async () => {
  await withDatabase(async ({ db }) => {
    await db.query("DELETE FROM rebate_rules");
    await db.query("INSERT INTO rebate_rules (rule_name, pay_within_days, rebate_percent, active) VALUES ('Same Day', 0, 3, TRUE)");
    const [first] = await splitDay(db, credit({ bill_number: "T-1" }), credit({ bill_number: "T-2", items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    const typed = await pay({ purchase_id: first, amount: 500, manual_rebate: 10, payment_date: "2026-12-02" });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    const open = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-02", headers);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const row = open.body.bills.find((bill) => Number(bill.id) === Number(first));
    assert.equal(row.rebate_amount, 0, "same day would give 3%, but the typed rebate is final");
    const rest = await pay({ purchase_id: first, amount: 510, payment_date: "2026-12-02" });
    assert.equal(rest.status, 201, JSON.stringify(rest.body));
    assert.equal(money(rest.body.rebate_amount), 0);
    assert.equal(rest.body.settles_bill, true);
  });
});

test("C: paying a day together adds no automatic rebate to a bill whose rebate was typed", async () => {
  // Found 27 Dec 2026 while carrying the mandi tax tick through this route. The preview route reads
  // `getSupplierOpenBills`, which computes `rebate_manual` over the bill and its payments, so it
  // honoured the 3 Dec rule; the route that actually takes the money built its own bill array and
  // never set that flag, so `planDayBills` read it as false and put the automatic rebate on top of
  // the typed one. The preview and the payment disagreed, and the payment is the one that pays.
  await withDatabase(async ({ db }) => {
    await db.query("DELETE FROM rebate_rules");
    await db.query("INSERT INTO rebate_rules (rule_name, pay_within_days, rebate_percent, active) VALUES ('Same Day', 0, 3, TRUE)");
    const [first, second] = await splitDay(db, credit({ bill_number: "M-1" }), credit({ bill_number: "M-2", items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    // A rebate typed on a part payment of the first bill. From here the bill earns nothing more.
    const typed = await pay({ purchase_id: first, amount: 500, manual_rebate: 10, payment_date: "2026-12-02" });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));

    const preview = await probe(app, "GET", "/accounts/supplier-day-bills?account_key=SUPPLIER-40&date=2026-12-02&payment_date=2026-12-02", headers);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const previewed = preview.body.bills.find((bill) => Number(bill.id) === Number(first));
    assert.equal(previewed.rebate_amount, 0, "the preview already knew: the typed rebate is final");

    const group = await pay({ purchase_ids: [first, second], amount: preview.body.amount_to_settle, payment_date: "2026-12-02" });
    assert.equal(group.status, 201, JSON.stringify(group.body));
    const paidFirst = group.body.payments.find((row) => Number(row.purchase_id) === Number(first));
    assert.equal(money(paidFirst.rebate_amount), 0, "no 3% on top of the rebate the owner typed");
    assert.equal(await outstanding(), 0, "and the day still clears to nothing");
  });
});
