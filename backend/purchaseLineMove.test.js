"use strict";

/**
 * Moving one fruit of a bill to the supplier it really came from (26 Dec 2026).
 *
 * The owner: "agar galti se koi product kisi aur k supplier me chala jaye, aur vo product sell b ho
 * chuka he, toh kya kre? ... jese 4-5 item he usme 1-2 item dusre supplier k he."
 *
 * Taking a fruit off a bill already existed (1 Dec 2026) but it ends the lot, so it refuses a fruit
 * whose stock has been sold -- which is exactly the case he has. A move is the same split to a
 * different end: the fruit and its lot go to a live bill under the right supplier, and the lot is
 * left completely alone, so the kilos stay on the shelf and every bill already cut from it still
 * points at it. That is why a sold fruit can be moved although it cannot be taken off, and it is
 * the one thing these tests guard hardest.
 *
 * Run against the real schema on PGlite (`initializeDatabase()`'s own SQL, then every registered
 * cloud migration), through the real handlers, because the money and the stock are the point.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const between = (start, end) => {
  const from = SOURCE.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = SOURCE.indexOf(end, from + start.length);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return SOURCE.slice(from, to);
};

const { loadServerApp, setQueryResponder, clearQueryResponder, setConnectionResponder, clearConnectionResponder } = require("./routeAuthCoverage");

// Loaded through the rig, as every other route suite does, so the server comes up isolated: no
// Postgres, no port, no cloud. Requiring it directly hangs waiting for a database.
loadServerApp();
const server = require("./server");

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

const WRONG_SUPPLIER = 40;
const RIGHT_SUPPLIER = 41;
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES
    (${WRONG_SUPPLIER}, 'Neeraj Fruits', 1, 0), (${RIGHT_SUPPLIER}, 'Mandi Traders', 1, 0),
    (42, 'Closed Traders', 1, 0);
  UPDATE suppliers SET active = FALSE WHERE id = 42;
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
const call = async (handler, { body = {}, params = {} } = {}) => {
  let statusCode = 200;
  let payload;
  const res = { status(code) { statusCode = code; return this; }, json(value) { payload = value; return this; } };
  operationCounter += 1;
  await handler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `line-move-test-${operationCounter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};

const save = (body) => call(server.createPurchaseBillHandler, { body });
const one = async (db, sql, values = []) => (await db.query(sql, values)).rows[0];
const all = async (db, sql, values = []) => (await db.query(sql, values)).rows;

/**
 * A completed bill from the wrong supplier with three fruits: Apple 10 Kg at 100, Mango 4 Kg at
 * 250, Kiwi 2 Kg at 300. Mango is the one that really came from Mandi Traders.
 */
const threeFruitBill = async (db, extra = {}) => {
  const saved = await save({
    supplier_id: WRONG_SUPPLIER, branch_id: 1, purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT",
    purchase_date: "2026-12-02", freight_charges: 0, labour_charges: 0, other_charges: 0,
    paid_amount: 0, payment_date: null, purchase_charges: [],
    items: [
      { product_id: 10, quantity: 10, purchase_rate: 100 },
      { product_id: 11, quantity: 4, purchase_rate: 250 },
      { product_id: 12, quantity: 2, purchase_rate: 300 },
    ],
    ...extra,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const items = await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY product_id", [saved.body.purchase_id]);
  const lots = await all(db, "SELECT * FROM inventory_batches WHERE purchase_id = $1 ORDER BY product_id", [saved.body.purchase_id]);
  assert.equal(items.length, 3);
  assert.equal(lots.length, 3);
  return { id: saved.body.purchase_id, items, lots, mango: items[1], mangoLot: lots[1] };
};

const editLines = (purchaseId, items, extra = {}) => call(server.editPurchaseBillLinesHandler, {
  params: { id: String(purchaseId) },
  body: {
    supplier_id: WRONG_SUPPLIER, branch_id: 1, purchase_date: "2026-12-02", purchase_bill_status: "BILL_COMPLETED",
    purchase_type: "CREDIT", freight_charges: 0, labour_charges: 0, other_charges: 0, paid_amount: 0,
    payment_date: null, purchase_charges: [], reason: "Mango was Mandi Traders' crate, not Neeraj's",
    items, ...extra,
  },
});

/**
 * Every line sent as the edit screen sends it -- each fruit with its own quantity and rate, exactly
 * as stored -- with one of them carrying an instruction.
 */
const asLine = (item) => ({
  purchase_item_id: item.id,
  quantity: Number(item.quantity),
  purchase_rate: Number(item.purchase_rate),
});
const linesWith = (items, itemId, change) => items.map((item) => (
  Number(item.id) === Number(itemId) ? { ...asLine(item), ...change } : asLine(item)
));

// ---------------------------------------------------------------------------------------------
// 1. The move itself
// ---------------------------------------------------------------------------------------------

test("a fruit moves to the right supplier's own bill, and its stock is not touched", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await threeFruitBill(db);
    const stockBefore = await all(db, "SELECT COUNT(*)::INTEGER AS rows FROM stock_transactions", []);
    const before = await one(db, "SELECT * FROM purchases WHERE id = $1", [bill.id]);
    const mangoNet = Number(bill.mango.net_payable);

    const moved = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: RIGHT_SUPPLIER }));
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.moved.length, 1, "one fruit moved");
    assert.equal(moved.body.removed.length, 0, "and nothing was taken off");

    const newBillId = moved.body.moved[0].purchase.id;
    const newBill = await one(db, "SELECT * FROM purchases WHERE id = $1", [newBillId]);
    assert.equal(Number(newBill.supplier_id), RIGHT_SUPPLIER, "the new bill is the right supplier's");
    assert.equal(newBill.supplier_name, "Mandi Traders");
    assert.equal(newBill.purchase_status, "ACTIVE", "a moved fruit's bill is live, not cancelled");
    assert.equal(newBill.cancelled_at, null, "and carries no cancellation time");
    assert.equal(newBill.cancelled_by, null);
    assert.equal(newBill.bill_number, null, "the old supplier's bill number stays theirs");
    assert.match(newBill.cancellation_reason, /^Moved from bill #/, "where it came from is on the row");
    assert.equal(Number(newBill.net_payable), mangoNet, "the mango line's own money is what the right supplier is owed");
    assert.equal(Number(newBill.balance_amount), mangoNet, "and all of it is still owed");

    // The lot is the same lot: same id, same kilos, still on the shelf, now the new supplier's.
    const lot = await one(db, "SELECT * FROM inventory_batches WHERE id = $1", [bill.mangoLot.id]);
    assert.equal(Number(lot.purchase_id), Number(newBillId), "it hangs off the new bill");
    assert.equal(Number(lot.supplier_id), RIGHT_SUPPLIER, "and names the right supplier");
    assert.equal(Number(lot.remaining_qty), Number(bill.mangoLot.remaining_qty), "the kilos on the shelf are untouched");
    assert.equal(Number(lot.purchase_qty), Number(bill.mangoLot.purchase_qty));
    assert.notEqual(lot.batch_status, "CANCELLED", "the lot is alive, unlike a taken-off one");

    const stockAfter = await all(db, "SELECT COUNT(*)::INTEGER AS rows FROM stock_transactions", []);
    assert.equal(stockAfter[0].rows, stockBefore[0].rows, "no stock went out: nothing left the shop");

    // The bill it left stands without the mango, and the two together come to what the one bill did.
    const source = await one(db, "SELECT * FROM purchases WHERE id = $1", [bill.id]);
    assert.equal(source.purchase_status, "EDITED", "the bill it left stands, marked edited as any corrected bill is");
    const sourceItems = await all(db, "SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY product_id", [bill.id]);
    assert.deepEqual(sourceItems.map((item) => Number(item.product_id)), [10, 12], "only the mango left");
    assert.equal(Number(source.basic_amount), 1600, "10x100 + 2x300");
    assert.equal(
      Number(source.net_payable) + Number(newBill.net_payable),
      Number(before.net_payable),
      "the two bills together are the one bill, to the paisa",
    );

    const audit = await one(db, "SELECT * FROM purchase_audit_trail WHERE purchase_id = $1", [newBillId]);
    assert.equal(audit.action, "MOVED_TO_SUPPLIER", "the move is its own action, not a cancellation");
  });
});

test("a fruit already sold can be moved, although it still cannot be taken off", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await threeFruitBill(db);
    // 1.5 Kg of the mango has been billed to customers; this is how a part-sold lot looks.
    await db.query("UPDATE inventory_batches SET remaining_qty = 2.5 WHERE id = $1", [bill.mangoLot.id]);

    const takenOff = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { remove: true }));
    assert.equal(takenOff.status, 409, JSON.stringify(takenOff.body));
    assert.match(takenOff.body.message, /sold/i, "taking it off is still refused, because that ends the lot");

    const moved = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: RIGHT_SUPPLIER }));
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    const lot = await one(db, "SELECT * FROM inventory_batches WHERE id = $1", [bill.mangoLot.id]);
    assert.equal(Number(lot.remaining_qty), 2.5, "what is left on the shelf is exactly what was left");
    assert.equal(Number(lot.purchase_qty), 4, "and what came in is still what came in, so the sold kilos still add up");
    assert.equal(Number(lot.supplier_id), RIGHT_SUPPLIER);
  });
});

test("two fruits of a bill can move to two different suppliers in one go", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await threeFruitBill(db);
    await db.query("INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (43, 'Third Traders', 1, 0)");
    const moved = await editLines(bill.id, [
      asLine(bill.items[0]),
      { ...asLine(bill.items[1]), move_to_supplier_id: RIGHT_SUPPLIER },
      { ...asLine(bill.items[2]), move_to_supplier_id: 43 },
    ]);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.moved.length, 2);
    const suppliers = moved.body.moved.map((entry) => Number(entry.purchase.supplier_id)).sort();
    assert.deepEqual(suppliers, [RIGHT_SUPPLIER, 43], "one bill each, under the supplier picked for it");
    const source = await one(db, "SELECT * FROM purchases WHERE id = $1", [bill.id]);
    assert.equal(Number(source.basic_amount), 1000, "the apple alone is left on the bill");
  });
});

// ---------------------------------------------------------------------------------------------
// 2. What a move is refused for, before anything is written
// ---------------------------------------------------------------------------------------------

const snapshot = async (db) => JSON.stringify({
  purchases: await all(db, "SELECT id, supplier_id, purchase_status, net_payable FROM purchases ORDER BY id", []),
  items: await all(db, "SELECT id, purchase_id, product_id, net_payable FROM purchase_items ORDER BY id", []),
  lots: await all(db, "SELECT id, purchase_id, supplier_id, purchase_qty, remaining_qty, batch_status FROM inventory_batches ORDER BY id", []),
  stock: await all(db, "SELECT COUNT(*)::INTEGER AS rows FROM stock_transactions", []),
});

test("a move the owner cannot have meant is refused, and writes nothing", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await threeFruitBill(db);
    const untouched = await snapshot(db);

    const same = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: WRONG_SUPPLIER }));
    assert.equal(same.status, 400, JSON.stringify(same.body));
    assert.equal(same.body.code, "PURCHASE_LINE_MOVE_SAME_SUPPLIER");

    const missing = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: 9999 }));
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
    assert.equal(missing.body.code, "PURCHASE_LINE_MOVE_SUPPLIER_MISSING");

    const switchedOff = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: 42 }));
    assert.equal(switchedOff.status, 404, JSON.stringify(switchedOff.body));
    assert.equal(switchedOff.body.code, "PURCHASE_LINE_MOVE_SUPPLIER_MISSING", "a switched-off supplier is not a destination");

    const both = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: RIGHT_SUPPLIER, remove: true }));
    assert.equal(both.status, 400, JSON.stringify(both.body));
    assert.equal(both.body.code, "PURCHASE_LINE_MOVE_AND_REMOVE");

    const everything = await editLines(bill.id, bill.items.map((item) => ({ ...asLine(item), move_to_supplier_id: RIGHT_SUPPLIER })));
    assert.equal(everything.status, 409, JSON.stringify(everything.body));
    assert.equal(everything.body.code, "PURCHASE_LINES_ALL_MOVED");
    assert.match(everything.body.message, /change its supplier instead/, "the owner is told the one-step way to do it");

    assert.equal(await snapshot(db), untouched, "every refusal above wrote nothing");
  });
});

test("a fruit cannot be moved off a bill that already has money paid on it", async () => {
  await withDatabase(async ({ db }) => {
    const bill = await threeFruitBill(db, { purchase_type: "CASH", payment_mode: "CASH", paid_amount: 500, payment_date: "2026-12-02" });
    const untouched = await snapshot(db);
    const moved = await editLines(bill.id, linesWith(bill.items, bill.mango.id, { move_to_supplier_id: RIGHT_SUPPLIER }), {
      purchase_type: "CASH", payment_mode: "CASH", paid_amount: 500, payment_date: "2026-12-02",
    });
    assert.equal(moved.status, 409, JSON.stringify(moved.body));
    assert.equal(moved.body.code, "PURCHASE_MOVE_NEEDS_UNPAID_BILL");
    assert.match(moved.body.message, /Cancel the payment first/);
    assert.match(moved.body.message, /500\.00 paid/, "the owner is told how much is on it");
    assert.equal(await snapshot(db), untouched, "the refusal came before any write");
  });
});

// ---------------------------------------------------------------------------------------------
// 3. The rules, read off the source, so a later change cannot quietly undo them
// ---------------------------------------------------------------------------------------------

test("the split writes a live row for a move and a cancelled one for a take-off", () => {
  const helper = between("const splitOutCancelledPurchaseItem = async", "\n};\n");
  assert.match(helper, /moveToSupplier \? itemNet : 0/, "a moved bill owes its new supplier the money; a cancelled one owes nothing");
  assert.match(helper, /moveToSupplier \? "ACTIVE" : "CANCELLED"/);
  assert.match(helper, /CASE WHEN \$33::BOOLEAN THEN CURRENT_TIMESTAMP ELSE NULL END/, "only a take-off is stamped cancelled");
  assert.match(helper, /moveToSupplier\s*\n?\s*\? "UPDATE inventory_batches SET purchase_id = \$1, supplier_id = \$3 WHERE id = \$2/,
    "a moved lot keeps its kilos and its status: only the bill and the supplier change");
  assert.match(helper, /const remainingQty = moveToSupplier \? 0 : Number\(lot\.remaining_qty \|\| 0\);/,
    "and nothing goes out of stock, because nothing left the shop");
  assert.match(helper, /if \(sold > 0 && !moveToSupplier\)/, "a sold fruit may be moved, never taken off");
});

test("both line writers resolve every move before they write, and skip a moved line like a removed one", () => {
  for (const name of ["const rewritePendingArrivalLines = async", "const rewritePurchaseBillLines = async"]) {
    const writer = between(name, "\n};\n");
    assert.match(writer, /const resolvedMoves = await resolvePurchaseLineMoves\(client, \{ paired, linesByItem, oldPurchase \}\);/, name);
    assert.ok(
      writer.indexOf("resolvePurchaseLineMoves") < writer.indexOf("splitOutCancelledPurchaseItem"),
      `${name} resolves the moves before it splits anything off`,
    );
    assert.match(writer, /const leaving = \(\{ item \}\) => purchaseLineRemoved\(linesByItem\.get\(Number\(item\.id\)\)\) \|\| moves\.has\(Number\(item\.id\)\);/, name);
    assert.match(writer, /if \(leaving\(\{ item \}\)\) continue;/, `${name} prices only the fruits that stay`);
  }
});

test("the handler posts a moved bill into the new supplier's books", () => {
  const handler = between("const editPurchaseBillLinesHandler = async", "\n};\n");
  assert.match(handler, /for \(const move of edit\.moved \|\| \[\]\) \{/);
  assert.match(handler, /if \(move\.purchase\?\.purchase_bill_status === "BILL_PENDING"\) continue;/, "a pending arrival carries no money to post");
  assert.match(handler, /await postPurchaseEntry\(client, \{\s*\n\s*purchase: move\.purchase,/);
  assert.ok(
    handler.indexOf("postPurchaseBillRestated") < handler.indexOf("for (const move of edit.moved"),
    "the bill it left is restated first, then the new bill is posted, so the books never double-count",
  );
});
