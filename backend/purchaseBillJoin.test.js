"use strict";

/**
 * One bill per supplier per day (2 Dec 2026). The owner: "ek din ka bill ek supplier ka ... chahe
 * kisi ne b entry ki ho, ek hi din me usi supplier ka ek hi combine hokr bill banna chahiye."
 *
 * Three layers are pinned:
 *   - the join rules (`purchaseBillJoin.js`), as a pure function;
 *   - the create handler's order: lock the shop+supplier+day, find the bill, then join it or insert
 *     a new one; and the money of a joined bill priced by the same helper a new bill and an edit use;
 *   - the whole path against the real schema on PGlite: a joined bill equals the same goods entered
 *     as one bill, to the paisa.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const join = require("./purchaseBillJoin");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const between = (start, end) => {
  const from = SOURCE.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = SOURCE.indexOf(end, from + start.length);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return SOURCE.slice(from, to);
};

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

const entry = (extra = {}) => ({
  companyId: 1,
  branchId: 1,
  supplierId: 40,
  purchaseDate: "2026-12-02",
  purchaseBillStatus: "BILL_COMPLETED",
  purchaseType: "CREDIT",
  billNumber: null,
  ...extra,
});

const bill = (extra = {}) => ({
  id: 41,
  company_id: 1,
  branch_id: 1,
  supplier_id: 40,
  purchase_date: "2026-12-02",
  purchase_status: "ACTIVE",
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  paid_amount: "0.00",
  active_bill_payments: 0,
  bill_number: null,
  ...extra,
});

test("an open credit bill from the same supplier, shop and day takes the entry", () => {
  assert.equal(join.billJoinRefusal(bill(), entry()), null);
  assert.equal(join.choosePurchaseBillToJoin([bill()], entry()).bill.id, 41);
  // Any counter of the shop and any staff: neither is part of the key.
  assert.equal(join.billJoinRefusal(bill({ operational_location_id: 9, created_by: 7 }), entry()), null);
  // An edited bill is still open.
  assert.equal(join.billJoinRefusal(bill({ purchase_status: "EDITED" }), entry()), null);
});

test("another supplier, shop, company or day is not the same bill", () => {
  for (const other of [
    bill({ supplier_id: 41 }),
    bill({ branch_id: 2 }),
    bill({ company_id: 2 }),
    bill({ purchase_date: "2026-12-01" }),
    bill({ purchase_date: null }),
  ]) {
    assert.equal(join.billJoinRefusal(other, entry()), join.SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY);
  }
  assert.deepEqual(join.choosePurchaseBillToJoin([bill({ purchase_date: "2026-12-01" })], entry()), { bill: null, reason: null, blockingBill: null });
  // A legacy write with no company joins a legacy bill with no company, and only that.
  assert.equal(join.billJoinRefusal(bill({ company_id: null }), entry({ companyId: null })), null);
  assert.equal(join.billJoinRefusal(bill({ company_id: null }), entry()), join.SEPARATE_BILL.NOT_SAME_SUPPLIER_DAY);
});

test("a cancelled bill is never joined and never named", () => {
  const choice = join.choosePurchaseBillToJoin([bill({ purchase_status: "CANCELLED" })], entry());
  assert.deepEqual(choice, { bill: null, reason: null, blockingBill: null });
});

test("a paid bill is not joined: Paid now, paid amount, or a payment against it in Accounts", () => {
  for (const paid of [
    bill({ purchase_type: "CASH" }),
    bill({ paid_amount: "10.00" }),
    bill({ active_bill_payments: 1 }),
    // An unknown is not "no payments".
    bill({ active_bill_payments: undefined }),
    bill({ paid_amount: "abc" }),
  ]) {
    assert.equal(join.billJoinRefusal(paid, entry()), join.SEPARATE_BILL.PAID);
  }
  const choice = join.choosePurchaseBillToJoin([bill({ active_bill_payments: 1 })], entry());
  assert.equal(choice.bill, null);
  assert.equal(choice.reason, join.SEPARATE_BILL.PAID);
  assert.equal(
    join.separateBillReason({ reason: choice.reason, bill: choice.blockingBill, today: "2026-12-02" }),
    "Bill #41 from this supplier today is already paid, so this is a new bill.",
  );
  assert.equal(
    join.separateBillReason({ reason: choice.reason, bill: choice.blockingBill, today: "2026-12-03" }),
    "Bill #41 from this supplier on 2 Dec 2026 is already paid, so this is a new bill.",
  );
});

test("two different supplier bill numbers stay two bills; a missing number joins and the same number is preferred", () => {
  assert.equal(join.billJoinRefusal(bill({ bill_number: "A-12" }), entry({ billNumber: "A-13" })), join.SEPARATE_BILL.BILL_NUMBER_DIFFERS);
  assert.equal(join.billJoinRefusal(bill({ bill_number: "a-12 " }), entry({ billNumber: "A-12" })), null, "case and spaces do not make two bills");
  assert.equal(join.billJoinRefusal(bill({ bill_number: "A-12" }), entry()), null);
  assert.equal(join.billJoinRefusal(bill(), entry({ billNumber: "A-12" })), null);
  const choice = join.choosePurchaseBillToJoin(
    [bill({ id: 41 }), bill({ id: 42, bill_number: "A-12" })],
    entry({ billNumber: "A-12" }),
  );
  assert.equal(choice.bill.id, 42, "the bill with the entry's number");
  const reason = join.choosePurchaseBillToJoin([bill({ bill_number: "A-12" })], entry({ billNumber: "B-1" }));
  assert.match(join.separateBillReason({ ...reason, bill: reason.blockingBill, today: "2026-12-02" }), /different supplier bill number \(A-12\)/);
});

test("with several open bills from before this change, the oldest is joined; none is merged", () => {
  const choice = join.choosePurchaseBillToJoin([bill({ id: 50 }), bill({ id: 44 })], entry());
  assert.equal(choice.bill.id, 44);
});

test("a Paid now entry always makes its own bill, and says so only when an open bill was there", () => {
  const cash = entry({ purchaseType: "CASH" });
  assert.equal(join.entryCanJoin(cash), false);
  const choice = join.choosePurchaseBillToJoin([bill()], cash);
  assert.equal(choice.bill, null);
  assert.equal(choice.reason, join.SEPARATE_BILL.ENTRY_PAID_NOW);
  assert.match(join.separateBillReason({ reason: choice.reason, bill: choice.blockingBill, today: "2026-12-02" }), /^A bill paid now is kept on its own, so this is a new bill and not part of bill #41 from this supplier today\.$/);
  assert.deepEqual(join.choosePurchaseBillToJoin([bill({ purchase_type: "CASH" })], cash), { bill: null, reason: null, blockingBill: null });
});

test("an arrival joins the day's arrival, never a completed bill, and a bill never joins an arrival", () => {
  const arrival = entry({ purchaseBillStatus: "BILL_PENDING", purchaseType: "CREDIT" });
  assert.equal(join.entryCanJoin(arrival), true, "an arrival joins whatever purchase type the form sent");
  const pendingBill = bill({ purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" });
  assert.equal(join.billJoinRefusal(pendingBill, arrival), null);
  assert.equal(join.billJoinRefusal(bill(), arrival), join.SEPARATE_BILL.STATUS_DIFFERS);
  assert.equal(join.billJoinRefusal(pendingBill, entry()), join.SEPARATE_BILL.STATUS_DIFFERS);
  const choice = join.choosePurchaseBillToJoin([pendingBill], entry());
  assert.match(
    join.separateBillReason({ reason: choice.reason, bill: choice.blockingBill, today: "2026-12-02" }),
    /^Bill #41 from this supplier today is a stock arrival still waiting for its bill, so this is a new bill\. To bill that arrival instead, use Complete bill in Bills\.$/,
  );
  const other = join.choosePurchaseBillToJoin([bill()], arrival);
  assert.match(join.separateBillReason({ reason: other.reason, bill: other.blockingBill, today: "2026-12-02" }), /already a completed bill, so this stock arrival is a new bill/);
});

test("the nearest miss explains the new bill: another bill number, then paid, then another kind of bill", () => {
  const pending = bill({ id: 41, purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" });
  const paid = bill({ id: 42, paid_amount: 5 });
  const numbered = bill({ id: 43, bill_number: "N-7" });
  const paidFirst = join.choosePurchaseBillToJoin([pending, paid], entry());
  assert.equal(paidFirst.reason, join.SEPARATE_BILL.PAID);
  assert.equal(paidFirst.blockingBill.id, 42);
  const numberFirst = join.choosePurchaseBillToJoin([pending, paid, numbered], entry({ billNumber: "N-8" }));
  assert.equal(numberFirst.reason, join.SEPARATE_BILL.BILL_NUMBER_DIFFERS);
  assert.equal(numberFirst.blockingBill.id, 43);
});

test("the lock key is the shop, the supplier and the day, never the counter or the person", () => {
  assert.equal(join.supplierDayLockKey(entry()), "purchase-bill-day:1:1:40:2026-12-02");
  assert.equal(join.supplierDayLockKey(entry({ companyId: null })), "purchase-bill-day:-:1:40:2026-12-02");
  assert.equal(join.supplierDayLockKey(entry({ operationalLocationId: 7, actorId: 3 })), join.supplierDayLockKey(entry()));
});

test("the bills are locked before they are read, and the lock is taken first", async () => {
  const statements = [];
  const client = {
    query: async (sql, values) => {
      statements.push({ sql, values });
      if (/^SELECT id FROM purchases/.test(sql)) return { rows: [{ id: 41 }] };
      if (/FROM purchases p/.test(sql)) return { rows: [{ ...bill(), purchase_date: new Date(2026, 11, 2), purchase_day: "2026-12-02" }] };
      return { rows: [] };
    },
  };
  const rows = await join.lockSupplierDayBills(client, entry());
  assert.match(statements[0].sql, /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.deepEqual(statements[0].values, ["purchase-bill-day:1:1:40:2026-12-02"]);
  assert.match(statements[1].sql, /FOR UPDATE/);
  assert.match(statements[1].sql, /COALESCE\(purchase_status, 'ACTIVE'\) <> 'CANCELLED'/);
  assert.match(statements[1].sql, /company_id IS NOT DISTINCT FROM \$3::INTEGER/);
  assert.deepEqual(statements[1].values, [40, 1, 1, "2026-12-02"]);
  assert.match(statements[2].sql, /sp\.cancelled IS NOT TRUE/);
  assert.equal(rows[0].purchase_date, "2026-12-02", "the day is read as text, never a shifted Date");

  const none = [];
  const empty = await join.lockSupplierDayBills({ query: async (sql) => { none.push(sql); return { rows: [] }; } }, entry());
  assert.deepEqual(empty, []);
  assert.equal(none.length, 2, "no bills, no second read");
});

// ---------------------------------------------------------------------------------------------
// The handler's order
// ---------------------------------------------------------------------------------------------

test("the create handler locks, then finds, then joins or inserts; the client cannot opt out", () => {
  const handler = between("const createPurchaseBillHandler = async", 'app.post("/purchase-bill"');
  const replay = handler.indexOf('beginV3BusinessOperation(client, req, "purchase")');
  const scope = handler.indexOf("PURCHASE_REFERENCE_SCOPE_MISMATCH");
  const lock = handler.indexOf("purchaseBillJoin.lockSupplierDayBills(client, dayEntry)");
  const choose = handler.indexOf("purchaseBillJoin.choosePurchaseBillToJoin(sameDayBills, dayEntry)");
  const pendingInsert = handler.indexOf("INSERT INTO purchases");
  const completedJoin = handler.indexOf("UPDATE purchases\n           SET total_amount");
  assert.ok(replay > 0 && scope > replay, "an idempotent retry is answered before anything is looked for");
  assert.ok(lock > scope, "only a valid, in-scope entry takes the lock");
  assert.ok(choose > lock, "the bill is found only under the lock");
  assert.ok(pendingInsert > choose && completedJoin > choose, "joined or inserted only after it is found");
  assert.match(handler, /const dayEntry = \{ \.\.\.baseEntry, companyId: context\?\.company_id \|\| null \};/);
  assert.doesNotMatch(handler, /req\.body\.(join|separate|new_bill)/, "nothing in the request chooses");
  // The bill's own lines are locked as an edit locks them before they are repriced.
  assert.match(handler, /FROM purchase_items WHERE purchase_id = \$1 ORDER BY id FOR UPDATE", \[joinBill\.id\]/);
  assert.match(handler, /FROM inventory_batches WHERE purchase_id = \$1 ORDER BY id FOR UPDATE", \[joinBill\.id\]/);
  assert.match(handler, /pairPurchaseItemsWithLots\(joinedItems, joinedLots\)/);
  // The response says what happened.
  assert.match(handler, /joined_existing_bill: Boolean\(joinBill\)/);
  assert.match(handler, /separate_bill_reason: joinBill \? null : separateBillReason/);
  assert.match(handler, /'JOINED_ENTRY'/);
  assert.match(handler, /'ADDED_ITEMS'/);
});

test("a joined bill is priced by the one helper a new bill and an edit use", () => {
  const handler = between("const createPurchaseBillHandler = async", 'app.post("/purchase-bill"');
  const rewrite = between("const rewritePurchaseBillLines = async", "\n};\n");
  assert.match(handler, /const priceBill = \(bill, pairs\) => priceCompletedPurchaseBill\(client, \{/);
  assert.match(handler, /let priced = await priceBill\(joinBill, joinedPairs\);/);
  assert.match(handler, /\.\.\.entries\.map\(\(entry\) => \(\{ entry \}\)\),\n\s*\],/, "the bill's own fruits first, the entry's after");
  // A bill that cannot be priced again is left alone and the entry gets its own bill, never a refusal.
  assert.match(handler, /if \(priced\.error && joinBill\) \{[\s\S]*?joinBill = null;[\s\S]*?priced = await priceBill\(null, \[\]\);/);
  assert.match(rewrite, /await priceCompletedPurchaseBill\(client, \{/);
  // No second copy of the charge spread or the rebate decision.
  assert.doesNotMatch(handler, /const isLast = index ===/);
  assert.doesNotMatch(rewrite, /const isLast = index ===/);
  assert.doesNotMatch(handler, /decidePurchaseBillRebate\(/);
  assert.doesNotMatch(rewrite, /decidePurchaseBillRebate\(/);
  assert.equal((SOURCE.match(/const isLast = index === lines\.length - 1/g) || []).length, 1);
  // Arrivals share their provisional header too.
  assert.equal((handler.match(/arrivalProvisionalHeader\(/g) || []).length, 2);
});

// ---------------------------------------------------------------------------------------------
// The whole path, on PGlite
// ---------------------------------------------------------------------------------------------

const { loadServerApp, probe, setQueryResponder, clearQueryResponder, setConnectionResponder, clearConnectionResponder } = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const server = require("./server");
// The signing key `routeAuthCoverage` runs the server with.
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const headers = {
  authorization: `Bearer ${issueDeviceSession({ userId: 1, deviceId: "FZDEV-PURCHASE-JOIN", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY })}`,
  "content-type": "application/json",
};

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

const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES
    (40, 'Neeraj Fruits', 1, 0), (41, 'Mandi Traders', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150), (11, 'Mango', 'KG', 'LOCAL', 1, TRUE, 120),
    (12, 'Kiwi', 'KG', 'LOCAL', 1, TRUE, 300);
  INSERT INTO charge_types (id, company_id, charge_name, basis, measure_unit, flat_rate, active) VALUES
    (1, 1, 'Crate', 'FLAT', 'crate', 10, TRUE);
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
const save = async (body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.createPurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `purchase-join-test-${operationCounter}`, ...body },
    params: {},
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};

const credit = (extra = {}) => ({
  supplier_id: 40,
  branch_id: 1,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-12-02",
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
const HEADER = [
  "basic_amount", "mandi_tax_amount", "mandi_tax_percent", "freight_charges", "labour_charges", "other_charges",
  "gross_amount", "rebate_amount", "net_payable", "paid_amount", "balance_amount", "total_amount",
  "effective_cost_per_unit", "payment_status", "payment_timing", "purchase_type",
];
const headerOf = (row) => Object.fromEntries(HEADER.map((key) => [key, typeof row[key] === "string" && /^-?\d/.test(row[key]) ? Number(row[key]) : row[key]]));
const LINE = ["product_id", "quantity", "purchase_rate", "basic_amount", "mandi_tax_amount", "freight_charges", "labour_charges", "other_charges", "rebate_amount", "net_payable", "effective_cost_per_unit"];
const linesOf = (rows) => rows.map((row) => Object.fromEntries(LINE.map((key) => [key, Number(row[key])])));
const LOT = ["product_id", "purchase_qty", "remaining_qty", "purchase_rate", "effective_cost_per_unit", "freight_charges", "labour_charges", "other_charges", "gross_amount", "net_payable", "balance_amount"];
const lotsOf = (rows) => rows.map((row) => Object.fromEntries(LOT.map((key) => [key, Number(row[key])])));

/** Two staff, one supplier, one day: Apple with freight and crates, then Mango with labour and crates. */
const FIRST = credit({ freight_charges: 50, other_charges: 5, purchase_charges: [{ charge_type_id: 1, quantity: 3 }] });
const SECOND = credit({
  labour_charges: 20, other_charges: 7, purchase_charges: [{ charge_type_id: 1, quantity: 2, manual_amount: 12 }],
  items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }],
});
/** The same goods entered as one bill. */
const AT_ONCE = credit({
  freight_charges: 50, labour_charges: 20, other_charges: 12,
  purchase_charges: [{ charge_type_id: 1, quantity: 3 }, { charge_type_id: 1, quantity: 2, manual_amount: 12 }],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }, { product_id: 11, quantity: 4, purchase_rate: 250 }],
});

test("the second entry of the day goes on the first bill, and the bill equals the goods entered at once", async () => {
  const reference = await withDatabase(async ({ db }) => {
    const saved = await save(AT_ONCE);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(saved.body.joined_existing_bill, false);
    assert.equal(saved.body.separate_bill_reason, null, "no bill that day, nothing to explain");
    const id = saved.body.purchase_id;
    return {
      header: headerOf(await one(db, "SELECT * FROM purchases WHERE id = $1", [id])),
      items: linesOf(await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id])),
      lots: lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id])),
    };
  });

  await withDatabase(async ({ db }) => {
    const first = await save(FIRST);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.joined_existing_bill, false);
    const second = await save(SECOND);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.joined_existing_bill, true);
    assert.equal(second.body.purchase_id, first.body.purchase_id, "the same bill");
    assert.deepEqual(second.body.purchase_ids, [first.body.purchase_id]);
    assert.equal(second.body.separate_bill_reason, null);
    assert.equal(second.body.items.length, 1, "only what this entry added, each with its line identity");
    assert.equal(second.body.lots.length, 1);
    assert.ok(second.body.items[0].line_global_id);
    assert.ok(second.body.lots[0].global_id);
    assert.equal(second.body.charges.length, 2, "the bill's crate lines, its own and the entry's");

    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 1, "one bill");
    const id = first.body.purchase_id;
    const joined = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    assert.deepEqual(headerOf(joined), reference.header, "the joined bill is the bill entered at once");
    assert.deepEqual(linesOf(await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id])), reference.items);
    assert.deepEqual(lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id])), reference.lots);
    assert.equal(Number(joined.other_charges), 5 + 30 + 7 + 24, "typed other and crates of both entries");
    assert.equal(joined.lot_name, null);

    const charges = await all(db, "SELECT charge_name, quantity, rate, amount, manual FROM purchase_charges WHERE purchase_id = $1 ORDER BY id", [id]);
    assert.deepEqual(charges.map((line) => [Number(line.quantity), Number(line.amount), line.manual]), [[3, 30, false], [2, 24, true]]);

    const movements = await all(db, "SELECT product_id, quantity, transaction_type, remarks FROM stock_transactions ORDER BY id");
    assert.deepEqual(movements.map((row) => [row.product_id, Number(row.quantity), row.transaction_type, row.remarks]), [
      [10, 10, "IN", `Purchase #${id}`],
      [11, 4, "IN", `Purchase #${id}`],
    ], "stock IN once per fruit, the first fruit not again");

    const trail = await all(db, "SELECT action, edited_by, old_value, new_value FROM purchase_audit_trail WHERE purchase_id = $1 ORDER BY id", [id]);
    assert.deepEqual(trail.map((row) => row.action), ["ADDED_ITEMS", "JOINED_ENTRY"]);
    assert.equal(trail[1].edited_by, 1, "who entered it");
    assert.equal(trail[1].new_value.entered_by, 1);
    assert.equal(trail[1].old_value.items.length, 1, "the bill as it was before the entry");
    assert.equal(Number(trail[1].old_value.purchase.net_payable), Number(trail[0].new_value.purchase.net_payable));
    const changes = await all(db, "SELECT entity_id, payload FROM sync_change_log WHERE entity_type = 'purchase' ORDER BY change_id");
    assert.equal(changes.length, 2, "each save logs its purchase change");
    assert.equal(changes[1].payload.purchase.id, id, "the second change carries the joined bill");
  });
});

test("a paid bill, a Paid now entry, another bill number or another day each make a new bill", async () => {
  await withDatabase(async ({ db }) => {
    const first = await save(credit());
    const billId = first.body.purchase_id;

    // Paid now: its own bill, and the owner is told why.
    const paidNow = await save(credit({ purchase_type: "CASH", payment_mode: "CASH", paid_amount: 989.4, payment_date: "2026-12-02", items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    assert.equal(paidNow.status, 201, JSON.stringify(paidNow.body));
    assert.notEqual(paidNow.body.purchase_id, billId);
    assert.equal(paidNow.body.joined_existing_bill, false);
    assert.match(paidNow.body.separate_bill_reason, new RegExp(`^A bill paid now is kept on its own, so this is a new bill and not part of bill #${billId} from this supplier `));

    // A different supplier bill number: two bills.
    const numbered = await save(credit({ bill_number: "N-7", items: [{ product_id: 12, quantity: 1, purchase_rate: 300 }] }));
    assert.equal(numbered.body.joined_existing_bill, true, "the open bill has no number: it takes this one");
    assert.equal(numbered.body.purchase_id, billId);
    assert.equal((await one(db, "SELECT bill_number FROM purchases WHERE id = $1", [billId])).bill_number, "N-7");
    const other = await save(credit({ bill_number: "N-8" }));
    assert.equal(other.body.joined_existing_bill, false);
    assert.match(other.body.separate_bill_reason, new RegExp(`^Bill #${billId} from this supplier .* has a different supplier bill number \\(N-7\\), so this is a new bill\\.$`));

    // Another day, or another supplier: a new bill with nothing to explain.
    const tomorrow = await save(credit({ purchase_date: "2026-12-03" }));
    assert.equal(tomorrow.body.joined_existing_bill, false);
    assert.equal(tomorrow.body.separate_bill_reason, null);
    const otherSupplier = await save(credit({ supplier_id: 41 }));
    assert.equal(otherSupplier.body.joined_existing_bill, false);
    assert.equal(otherSupplier.body.separate_bill_reason, null);
  });
});

test("a payment against the day's bill in Accounts closes it; the next entry is a new bill and says why", async () => {
  await withDatabase(async ({ db }) => {
    const first = await save(credit());
    const billId = first.body.purchase_id;
    await db.query(
      `INSERT INTO supplier_payments (supplier_id, purchase_id, payment_amount, payment_mode, payment_date, branch_id, company_id)
       VALUES (40, $1, 100, 'CASH', '2026-12-02', 1, 1)`,
      [billId]
    );
    const second = await save(credit({ items: [{ product_id: 11, quantity: 1, purchase_rate: 250 }] }));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.joined_existing_bill, false);
    assert.notEqual(second.body.purchase_id, billId);
    assert.match(second.body.separate_bill_reason, new RegExp(`^Bill #${billId} from this supplier .* is already paid, so this is a new bill\\.$`));
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchase_items WHERE purchase_id = $1", [billId])).n), 1, "the paid bill is not touched");

    // GET /purchases carries the count, so Purchase Entry's note never offers a paid bill.
    const listed = await probe(app, "GET", "/purchases", headers);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(
      listed.body.map((row) => [row.id, row.active_bill_payments]).sort((left, right) => left[0] - right[0]),
      [[billId, 1], [second.body.purchase_id, 0]],
    );

    // With the payment cancelled, both bills are open: the oldest is joined, and the two stay two.
    await db.query("UPDATE supplier_payments SET cancelled = TRUE WHERE purchase_id = $1", [billId]);
    const third = await save(credit({ items: [{ product_id: 12, quantity: 1, purchase_rate: 300 }] }));
    assert.equal(third.body.joined_existing_bill, true);
    assert.equal(third.body.purchase_id, billId, "the oldest open bill; the two are never merged");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases WHERE purchase_status <> 'CANCELLED'")).n), 2);
  });
});

test("a day's bill that cannot be priced again is left as it is, and the entry is a bill of its own", async () => {
  await withDatabase(async ({ db }) => {
    const first = await save(credit());
    const before = await one(db, "SELECT * FROM purchases WHERE id = $1", [first.body.purchase_id]);
    // A fruit on that bill made inactive since: the bill could no longer be priced as an edit.
    await db.query("UPDATE products SET active = FALSE WHERE id = 10");
    const second = await save(credit({ items: [{ product_id: 11, quantity: 1, purchase_rate: 250 }] }));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.joined_existing_bill, false);
    assert.equal(second.body.separate_bill_reason, `Bill #${before.id} from this supplier could not be added to (This fruit is not in the product list any more, so this purchase cannot be saved. Put it back in Products, or take its line off.), so this is a new bill.`);
    const after = await one(db, "SELECT * FROM purchases WHERE id = $1", [before.id]);
    assert.deepEqual(headerOf(after), headerOf(before), "the day's bill is untouched");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchase_items WHERE purchase_id = $1", [before.id])).n), 1);
  });
});

test("a retried device operation is answered from its first result and never adds its lines twice", async () => {
  await withDatabase(async ({ db }) => {
    const location = await one(db, "SELECT id FROM operational_locations WHERE company_id = 1 AND branch_id = 1 ORDER BY id LIMIT 1")
      || await one(db, "INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default) VALUES (1, 1, 'MAIN', 'Main counter', TRUE) RETURNING id");
    // A scoped lot publishes its product by company identity (cloud migration 011's trigger).
    await db.query("UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL");
    const context = { company_id: 1, branch_id: 1, operational_location_id: location.id, device_id: "FZDEV-PURCHASE-JOIN", user_id: 1, assignment_generation: 1 };
    const send = async (body, key) => {
      let statusCode = 200;
      let payload;
      const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
      await server.createPurchaseBillHandler({
        auth: { userId: 1, branchId: 1, companyId: 1 },
        body: { ...body, idempotency_key: key },
        params: {},
        headers: {},
        v3OperationalContext: context,
      }, res);
      return { status: statusCode, body: payload };
    };
    const first = await send(credit(), "join-op-1");
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await send(SECOND, "join-op-2");
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.joined_existing_bill, true);
    const net = Number((await one(db, "SELECT net_payable FROM purchases WHERE id = $1", [first.body.purchase_id])).net_payable);

    const retried = await send(SECOND, "join-op-2");
    assert.equal(retried.status, 201);
    assert.equal(retried.body.idempotent_replay, true);
    assert.equal(retried.body.joined_existing_bill, true);
    assert.equal(retried.body.purchase_id, first.body.purchase_id);
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchase_items WHERE purchase_id = $1", [first.body.purchase_id])).n), 2, "not added twice");
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchase_charges WHERE purchase_id = $1", [first.body.purchase_id])).n), 1);
    assert.equal(Number((await one(db, "SELECT net_payable FROM purchases WHERE id = $1", [first.body.purchase_id])).net_payable), net);
  });
});

test("a cancelled bill is not joined", async () => {
  await withDatabase(async ({ db }) => {
    const first = await save(credit());
    await db.query("UPDATE purchases SET purchase_status = 'CANCELLED' WHERE id = $1", [first.body.purchase_id]);
    const second = await save(credit());
    assert.equal(second.body.joined_existing_bill, false);
    assert.equal(second.body.separate_bill_reason, null);
  });
});

test("stock arrivals join the day's arrival with a provisional header from every fruit", async () => {
  await withDatabase(async ({ db }) => {
    const arrival = (items, extra = {}) => save({
      supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02",
      purchase_charges: [], items, ...extra,
    });
    const first = await arrival([{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 120, lot_name: "A" }]);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await arrival([{ product_id: 11, quantity: 30, expected_purchase_rate: 70, temporary_sale_rate: 120 }], { bill_number: "AR-1" });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.joined_existing_bill, true);
    assert.equal(second.body.purchase_id, first.body.purchase_id);
    const header = await one(db, "SELECT * FROM purchases WHERE id = $1", [first.body.purchase_id]);
    assert.equal(Number(header.expected_purchase_rate), 75, "(10 x 90 + 30 x 70) / 40");
    assert.equal(Number(header.temporary_sale_rate), 120);
    assert.equal(header.lot_name, null, "two fruits, no single lot");
    assert.equal(header.bill_number, "AR-1");
    assert.equal(header.purchase_type, "PENDING_BILL");
    const lots = await all(db, "SELECT product_id, purchase_bill_status FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [header.id]);
    assert.deepEqual(lots.map((lot) => [lot.product_id, lot.purchase_bill_status]), [[10, "BILL_PENDING"], [11, "BILL_PENDING"]]);

    // A completed bill does not join the arrival; it says how to bill the arrival instead.
    const billed = await save(credit());
    assert.equal(billed.body.joined_existing_bill, false);
    assert.match(billed.body.separate_bill_reason, /is a stock arrival still waiting for its bill, so this is a new bill\. To bill that arrival instead, use Complete bill in Bills\.$/);
  });
});

test("an edit of a joined bill still works one line per fruit", async () => {
  await withDatabase(async ({ db }) => {
    const first = await save(FIRST);
    await save(SECOND);
    const id = first.body.purchase_id;
    const items = await all(db, "SELECT id FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    let statusCode = 200;
    let payload;
    const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
    await server.editPurchaseBillLinesHandler({
      auth: { userId: 1, branchId: 1, companyId: 1 },
      params: { id: String(id) },
      headers: {},
      v3OperationalContext: undefined,
      body: {
        ...AT_ONCE, reason: "Rate corrected", idempotency_key: "purchase-join-test-edit",
        items: [{ purchase_item_id: items[0].id, purchase_rate: 100 }, { purchase_item_id: items[1].id, purchase_rate: 250 }],
      },
    }, res);
    assert.equal(statusCode, 200, JSON.stringify(payload));
    assert.equal(Number(payload.purchase.net_payable), Number((await one(db, "SELECT net_payable FROM purchases WHERE id = $1", [id])).net_payable));
  });
});

/**
 * Completing an arrival joins the day's bill (11 Dec 2026).
 *
 * The audit of this rule found it enforced at only one of the places that write a bill's supplier
 * and date. `completePurchaseBillHandler` took no supplier-day lock and never asked
 * `choosePurchaseBillToJoin`, so the ordinary day ended with two completed bills for one supplier:
 *
 *   morning   goods arrive, rate not known      -> an arrival (BILL_PENDING)
 *   afternoon the supplier's own bill arrives    -> a completed bill, correctly its own (the two
 *                                                   are different kinds, reason STATUS_DIFFERS)
 *   evening   the arrival is billed              -> a SECOND completed bill, same supplier, same day
 *
 * Nothing unusual is needed to reach it. The owner: "ek supplier ki ek date pr combine ek hi bill
 * banega. toh ye saara flow proper kro."
 */
const completeArrival = async (purchaseId, body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.completePurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `purchase-complete-join-${operationCounter}`, ...body },
    params: { id: String(purchaseId) },
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};

test("billing an arrival joins the day's bill, and the result equals the goods entered at once", async () => {
  // What the day should come to: both fruits on one completed credit bill.
  const reference = await withDatabase(async ({ db }) => {
    const saved = await save(credit({
      freight_charges: 50,
      items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }, { product_id: 11, quantity: 4, purchase_rate: 250 }],
    }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    return {
      header: headerOf(bill),
      lines: linesOf(await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY product_id", [bill.id])),
      lots: lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY product_id", [bill.id])),
    };
  });

  await withDatabase(async ({ db }) => {
    // Morning: Apple arrives, rate not known yet.
    const arrival = await save({
      supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02",
      purchase_charges: [],
      items: [{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 140 }],
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));

    // Afternoon: the supplier's bill for the Mango. Correctly its own bill -- different kind.
    const typed = await save(credit({ items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }] }));
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    assert.equal(typed.body.joined_existing_bill, false, "an arrival and a completed bill are different kinds");
    assert.notEqual(typed.body.purchase_id, arrival.body.purchase_id);

    // Evening: the arrival is billed. Before this change that left two completed bills.
    const item = await one(db, "SELECT id FROM purchase_items WHERE purchase_id = $1", [arrival.body.purchase_id]);
    const completed = await completeArrival(arrival.body.purchase_id, {
      supplier_id: 40, branch_id: 1, purchase_type: "CREDIT", purchase_date: "2026-12-02",
      paid_amount: 0, payment_date: null, freight_charges: 50, labour_charges: 0, other_charges: 0,
      purchase_charges: [],
      items: [{ purchase_item_id: item.id, purchase_rate: 100 }],
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    // One bill left standing for the day, and it is the one the response names.
    const active = await all(
      db,
      "SELECT id FROM purchases WHERE supplier_id = 40 AND purchase_date = '2026-12-02' AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED' ORDER BY id",
      [],
    );
    assert.equal(active.length, 1, "one supplier, one day, one bill");
    assert.equal(Number(completed.body.purchase_id), Number(active[0].id), "and the response returns the bill that survived, never a cancelled one");
    assert.match(completed.body.message, /bills joined into bill #/);
    assert.equal(completed.body.joined_bill_ids.length, 1);

    // The other bill is cancelled as a cancel does it, with its figures kept and the reason said.
    const cancelled = await one(db, "SELECT * FROM purchases WHERE id = $1", [completed.body.joined_bill_ids[0]]);
    assert.equal(cancelled.purchase_status, "CANCELLED");
    assert.match(cancelled.cancellation_reason, /Joined into bill #/);
    assert.equal(Number(cancelled.balance_amount), 0, "nothing is owed on a bill that was absorbed");

    // And the money is the same, to the paisa, as the goods entered at once.
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [active[0].id]);
    assert.deepEqual(headerOf(bill), reference.header, "the joined bill's header");
    assert.deepEqual(
      linesOf(await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY product_id", [bill.id])),
      reference.lines,
      "one line per fruit, priced as if entered together",
    );
    assert.deepEqual(
      lotsOf(await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY product_id", [bill.id])),
      reference.lots,
      "and the stock moved once per fruit, at the joined bill's costs",
    );
  });
});

test("billing an arrival leaves a bill paid now alone, and joins nothing", async () => {
  await withDatabase(async ({ db }) => {
    const arrival = await save({
      supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02",
      purchase_charges: [],
      items: [{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 140 }],
    });
    // A bill paid at entry is never absorbed, so the day keeps two bills -- and completing the
    // arrival must still succeed. Refusing it over a bill it cannot absorb would block work the
    // owner is entitled to do.
    const paid = await save(credit({
      purchase_type: "CASH", payment_mode: "CASH", paid_amount: 900, payment_date: "2026-12-02",
      items: [{ product_id: 11, quantity: 4, purchase_rate: 250 }],
    }));
    assert.equal(paid.status, 201, JSON.stringify(paid.body));

    const item = await one(db, "SELECT id FROM purchase_items WHERE purchase_id = $1", [arrival.body.purchase_id]);
    const completed = await completeArrival(arrival.body.purchase_id, {
      supplier_id: 40, branch_id: 1, purchase_type: "CREDIT", purchase_date: "2026-12-02",
      paid_amount: 0, payment_date: null, freight_charges: 0, labour_charges: 0, other_charges: 0,
      purchase_charges: [],
      items: [{ purchase_item_id: item.id, purchase_rate: 100 }],
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body), "the completion itself still succeeds");
    assert.equal(completed.body.joined_bill_ids, undefined, "nothing was joined");
    assert.equal(Number(completed.body.purchase.id), Number(arrival.body.purchase_id), "its own bill is what comes back");

    const paidBill = await one(db, "SELECT * FROM purchases WHERE id = $1", [paid.body.purchase_id]);
    assert.equal(paidBill.purchase_status, "ACTIVE", "the paid bill was not touched");
    assert.equal(Number(paidBill.paid_amount), 900, "its payment is untouched");
    const active = await all(
      db,
      "SELECT id FROM purchases WHERE supplier_id = 40 AND purchase_date = '2026-12-02' AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED' ORDER BY id",
      [],
    );
    assert.equal(active.length, 2, "two bills, because a bill paid now is never absorbed");
  });
});

/**
 * Correcting a PENDING arrival of several fruits (11 Dec 2026).
 *
 * The owner opened a pending bill of 10 fruits, changed it, pressed save, and was told to update
 * the app. Updating would not have helped: the one-fruit edit refuses any bill with more than one
 * fruit, and the lines route refused a pending bill and sent him to Complete bill -- no answer when
 * the bill has not come and he only wants a quantity or a lot fixed. Both doors were shut.
 *
 * What this pins is the money. A pending arrival owes the supplier nothing, so the correction must
 * leave every completed-bill figure at zero and must not touch the lot's sale rate.
 */
const editArrivalLines = async (purchaseId, items, extra = {}) => {
  let statusCode = 200;
  let payload;
  const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
  operationCounter += 1;
  await server.editPurchaseBillLinesHandler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    params: { id: String(purchaseId) },
    headers: {},
    v3OperationalContext: undefined,
    body: {
      supplier_id: 40, branch_id: 1, purchase_date: "2026-12-02", purchase_bill_status: "BILL_PENDING",
      reason: "Crate count corrected", idempotency_key: `arrival-lines-${operationCounter}`, items, ...extra,
    },
  }, res);
  return { statusCode, payload };
};

const pendingArrival = async () => {
  const base = (items, extra = {}) => save({
    supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-02",
    purchase_charges: [], items, ...extra,
  });
  const first = await base([{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 120, lot_name: "A" }]);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await base([{ product_id: 11, quantity: 30, expected_purchase_rate: 70, temporary_sale_rate: 120 }]);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.purchase_id, first.body.purchase_id, "one supplier, one day, one bill");
  return first.body.purchase_id;
};

test("a pending arrival is corrected one line per fruit, and stays an arrival", async () => {
  await withDatabase(async ({ db }) => {
    const id = await pendingArrival();
    const items = await all(db, "SELECT id, product_id FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    const before = await all(db, "SELECT id, temporary_sale_rate FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id]);

    const { statusCode, payload } = await editArrivalLines(id, [
      { purchase_item_id: items[0].id, quantity: 12, purchase_rate: 95, lot_name: "A-1", lot_size: "10kg" },
      { purchase_item_id: items[1].id, quantity: 30, purchase_rate: 70 },
    ]);
    assert.equal(statusCode, 200, JSON.stringify(payload));

    const header = await one(db, "SELECT * FROM purchases WHERE id = $1", [id]);
    // The header is re-weighted from every fruit, not taken from one of them.
    // 3240 / 42 = 77.142857, written to both columns and each keeping its own precision:
    // `expected_purchase_rate` is NUMERIC(14,2), `effective_cost_per_unit` NUMERIC(14,4).
    assert.equal(Number(header.expected_purchase_rate), 77.14, "(12 x 95 + 30 x 70) / 42");
    assert.equal(Number(header.effective_cost_per_unit), 77.1429);
    assert.equal(header.purchase_bill_status, "BILL_PENDING", "it is still an arrival");
    assert.equal(header.purchase_type, "PENDING_BILL");
    assert.equal(header.edit_reason, "Crate count corrected");
    // Not one rupee of a completed bill's money.
    for (const column of ["gross_amount", "net_payable", "balance_amount", "rebate_amount", "mandi_tax_amount", "paid_amount", "other_charges"]) {
      assert.equal(Number(header[column] || 0), 0, `${column} must stay 0 on an arrival`);
    }

    const lots = await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id]);
    assert.equal(Number(lots[0].purchase_qty), 12);
    assert.equal(Number(lots[0].remaining_qty), 12);
    assert.equal(Number(lots[0].purchase_rate), 95);
    assert.equal(lots[0].lot_name, "A-1");
    assert.equal(lots[0].lot_size, "10kg");
    assert.equal(lots[0].purchase_bill_status, "BILL_PENDING");
    // The sale rate is the lot's own and is never rewritten here, least of all to 0 -- that would
    // make the arrival's stock unsellable.
    assert.deepEqual(lots.map((lot) => Number(lot.temporary_sale_rate)), before.map((lot) => Number(lot.temporary_sale_rate)));

    const audit = await one(db, "SELECT action FROM purchase_audit_trail WHERE purchase_id = $1 ORDER BY id DESC LIMIT 1", [id]);
    assert.equal(audit.action, "EDIT_PENDING_ARRIVAL");
    const owed = await all(db, "SELECT * FROM supplier_payments WHERE supplier_id = 40");
    assert.equal(owed.length, 0, "an arrival owes nothing, so correcting it pays nothing");
  });
});

test("a pending arrival's correction refuses the things that belong to the bill, changing nothing", async () => {
  await withDatabase(async ({ db }) => {
    const id = await pendingArrival();
    const items = await all(db, "SELECT id FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    const lines = [{ purchase_item_id: items[0].id, quantity: 10 }, { purchase_item_id: items[1].id, quantity: 30 }];
    const snapshot = async () => JSON.stringify({
      header: await one(db, "SELECT expected_purchase_rate, net_payable, edit_reason FROM purchases WHERE id = $1", [id]),
      lots: await all(db, "SELECT purchase_qty, remaining_qty, purchase_rate, temporary_sale_rate FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id]),
    });
    const untouched = await snapshot();

    // Charges and a typed rebate are the bill's, not the arrival's: refused, not quietly dropped.
    const charged = await editArrivalLines(id, lines, { purchase_charges: [{ charge_type_id: 1, quantity: 2 }] });
    assert.equal(charged.statusCode, 400, JSON.stringify(charged.payload));
    assert.equal(charged.payload.code, "PURCHASE_CHARGES_NEED_BILL");
    const rebated = await editArrivalLines(id, lines, { manual_rebate_amount: 50 });
    assert.equal(rebated.statusCode, 400, JSON.stringify(rebated.payload));
    assert.equal(rebated.payload.code, "MANUAL_REBATE_NEEDS_BILL");

    // Every fruit must be named, and at least one must stay.
    const half = await editArrivalLines(id, [lines[0]]);
    assert.equal(half.statusCode, 409, JSON.stringify(half.payload));
    assert.equal(half.payload.code, "PURCHASE_COMPLETE_LINES_MISMATCH");
    const none = await editArrivalLines(id, lines.map((line) => ({ ...line, remove: true })));
    assert.equal(none.statusCode, 409, JSON.stringify(none.payload));
    assert.equal(none.payload.code, "PURCHASE_LINES_ALL_REMOVED");
    const noReason = await editArrivalLines(id, lines, { reason: "" });
    assert.equal(noReason.statusCode, 400, JSON.stringify(noReason.payload));

    assert.equal(await snapshot(), untouched, "every refusal above wrote nothing");
  });
});

test("a pending arrival's quantity cannot drop below what has already been sold", async () => {
  await withDatabase(async ({ db }) => {
    const id = await pendingArrival();
    const items = await all(db, "SELECT id FROM purchase_items WHERE purchase_id = $1 ORDER BY id", [id]);
    const lots = await all(db, "SELECT id FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id]);
    // The arrival's stock is in the shop from the moment it is saved, so it can already have sold.
    await db.query("UPDATE inventory_batches SET remaining_qty = 4 WHERE id = $1", [lots[0].id]);
    const before = JSON.stringify(await all(db, "SELECT purchase_qty, remaining_qty FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id]));

    const tooLow = await editArrivalLines(id, [
      { purchase_item_id: items[0].id, quantity: 3 },
      { purchase_item_id: items[1].id, quantity: 30 },
    ]);
    assert.equal(tooLow.statusCode, 409, JSON.stringify(tooLow.payload));
    assert.match(tooLow.payload.message, /cannot be less than already sold quantity \(6\)/);
    assert.equal(JSON.stringify(await all(db, "SELECT purchase_qty, remaining_qty FROM inventory_batches WHERE purchase_id = $1 ORDER BY id", [id])), before,
      "the refusal came before any write");

    // Down to exactly what is sold is allowed, and leaves nothing on the shelf.
    const toSold = await editArrivalLines(id, [
      { purchase_item_id: items[0].id, quantity: 6 },
      { purchase_item_id: items[1].id, quantity: 30 },
    ]);
    assert.equal(toSold.statusCode, 200, JSON.stringify(toSold.payload));
    const lot = await one(db, "SELECT purchase_qty, remaining_qty FROM inventory_batches WHERE id = $1", [lots[0].id]);
    assert.equal(Number(lot.purchase_qty), 6);
    assert.equal(Number(lot.remaining_qty), 0);
  });
});
