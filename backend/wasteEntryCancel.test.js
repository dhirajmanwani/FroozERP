"use strict";

/**
 * Cancelling a waste entry, and putting its stock back (11 Dec 2026).
 *
 * ## What was wrong
 *
 * A waste entry takes stock out of a lot the moment it is saved -- `remaining_qty` down,
 * `waste_qty` up -- and `waste_entries` had no edit, no cancel and no delete. One mistyped quantity
 * therefore made the shop's stock permanently wrong, and left the loss standing in the balance
 * sheet, the P&L and the dashboard for ever. The owner: "waste entry ko edit nhi kr paa rha".
 *
 * ## What is pinned here
 *
 * Against the real schema (`initializeDatabase()`'s own SQL and then every registered cloud
 * migration, applied to PGlite):
 *   - cancelling returns the stock to the exact lot it came from, and takes `waste_qty` back down;
 *   - a waste spread over two lots gives each lot its own share back, not an even split;
 *   - the row is marked CANCELLED with who and why, and is never deleted;
 *   - cancelling twice is refused, so the stock cannot be restored twice;
 *   - a reason is required;
 *   - an entry with no lot trail, a trail that does not add up, and a lot cancelled since are each
 *     refused with their own code, and each leaves the stock exactly as it was;
 *   - the ledger gets a reversing IN row rather than losing the original OUT row;
 *   - the register still lists a cancelled entry;
 *   - and every total that reads `waste_entries` excludes cancelled rows. That last one is the
 *     reason this change touched twelve queries: a summary and a detail that disagree about which
 *     rows count is a failure this repo has already recorded.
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

loadServerApp();
const server = require("./server");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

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

/** One fruit, two lots of it: 10 kg at 100 and 5 kg at 120, so a share is never an even split. */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150);
  INSERT INTO inventory_batches (id, product_id, branch_id, batch_no, purchase_qty, remaining_qty, purchase_rate, purchase_date, lot_name, company_id)
  VALUES
    (500, 10, 1, 'B-500', 10, 10, 100, '2026-12-01', 'LOT-A', 1),
    (501, 10, 1, 'B-501', 5, 5, 120, '2026-12-02', 'LOT-B', 1);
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

let counter = 0;
const call = async (handler, { body = {}, params = {} } = {}) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  counter += 1;
  await handler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `waste-cancel-test-${counter}`, ...body },
    params,
    headers: {},
    v3OperationalContext: undefined,
  }, res);
  return { status: statusCode, body: payload };
};

const lot = async (db, id) => (await db.query("SELECT remaining_qty, waste_qty FROM inventory_batches WHERE id = $1", [id])).rows[0];
const entry = async (db, id) => (await db.query("SELECT * FROM waste_entries WHERE id = $1", [id])).rows[0];
const num = (value) => Number(value);

const wasteOf = (quantity, extra = {}) => ({
  product_id: 10,
  quantity,
  waste_type: "DAAGI",
  waste_date: "2026-12-10",
  ...extra,
});

test("cancelling puts the stock back on the lot it came from, and takes waste_qty down", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(4, { inventory_batch_id: 500 }) });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 6, "the waste took 4");
    assert.equal(num((await lot(db, 500)).waste_qty), 4);

    const cancelled = await call(server.cancelWasteEntryHandler, {
      params: { id: String(saved.body.id) },
      body: { reason: "Wrong quantity typed" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

    const after = await lot(db, 500);
    assert.equal(num(after.remaining_qty), 10, "all of it is back");
    assert.equal(num(after.waste_qty), 0, "and it is no longer counted as waste");
    assert.equal(num((await lot(db, 501)).remaining_qty), 5, "the other lot was never touched");
  });
});

test("the entry is kept, marked cancelled, with who and why", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(2, { inventory_batch_id: 500 }) });
    await call(server.cancelWasteEntryHandler, {
      params: { id: String(saved.body.id) },
      body: { reason: "Counted twice" },
    });
    const row = await entry(db, saved.body.id);
    assert.ok(row, "the row is never deleted -- what went wrong has to stay legible");
    assert.equal(row.waste_status, "CANCELLED");
    assert.equal(row.cancellation_reason, "Counted twice");
    assert.equal(num(row.cancelled_by), 1);
    assert.ok(row.cancelled_at, "and when");
    assert.equal(num(row.quantity), 2, "the original figures are not rewritten");
  });
});

test("cancelling twice is refused, so the stock cannot come back twice", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(3, { inventory_batch_id: 500 }) });
    const first = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Mistake" } });
    assert.equal(first.status, 200);
    const again = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Again" } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "WASTE_ALREADY_CANCELLED");
    assert.equal(num((await lot(db, 500)).remaining_qty), 10, "still 10, not 13");
  });
});

test("a reason is required, and asking without one changes nothing", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(3, { inventory_batch_id: 500 }) });
    const refused = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: {} });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, "WASTE_CANCEL_REASON_REQUIRED");
    assert.equal(num((await lot(db, 500)).remaining_qty), 7, "nothing was put back");
    assert.equal((await entry(db, saved.body.id)).waste_status, "ACTIVE");
  });
});

test("a waste spread over two lots gives each lot its own share back", async () => {
  await withDatabase(async ({ db }) => {
    // 12 of 15: all of LOT-A (10) and 2 of LOT-B, oldest first.
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(12) });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 0);
    assert.equal(num((await lot(db, 501)).remaining_qty), 3);

    const cancelled = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Re-count" } });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 10, "its own 10 back, not an even 6");
    assert.equal(num((await lot(db, 501)).remaining_qty), 5, "and its own 2");
    assert.equal(num((await lot(db, 500)).waste_qty), 0);
    assert.equal(num((await lot(db, 501)).waste_qty), 0);
  });
});

test("an entry with no record of which lots it used is refused, not guessed at", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(3, { inventory_batch_id: 500 }) });
    // What an entry saved before migration 033 looks like.
    await db.query("UPDATE waste_entries SET lot_allocations = NULL WHERE id = $1", [saved.body.id]);

    const refused = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Old entry" } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "WASTE_NO_LOT_TRAIL");
    assert.match(refused.body.message, /Inventory/, "and it names the way out rather than being a dead end");
    assert.equal(num((await lot(db, 500)).remaining_qty), 7, "nothing was restored on a guess");
    assert.equal((await entry(db, saved.body.id)).waste_status, "ACTIVE");
  });
});

test("a lot trail that does not add up is refused, and nothing moves", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(3, { inventory_batch_id: 500 }) });
    await db.query(
      "UPDATE waste_entries SET lot_allocations = $2::jsonb WHERE id = $1",
      [saved.body.id, JSON.stringify([{ inventory_batch_id: 500, quantity: 9 }])]
    );
    const refused = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Try" } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "WASTE_LOT_TRAIL_MISMATCH");
    assert.equal(num((await lot(db, 500)).remaining_qty), 7, "the 9 was never written back");
  });
});

test("a lot cancelled since the waste was entered is refused, and nothing moves", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(3, { inventory_batch_id: 500 }) });
    await db.query("UPDATE inventory_batches SET batch_status = 'CANCELLED' WHERE id = 500");

    const refused = await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Try" } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "WASTE_LOT_CANCELLED");
    assert.match(refused.body.message, /LOT-A/, "the message names the lot");
    assert.equal(num((await lot(db, 500)).remaining_qty), 7, "a cancelled lot is not refilled");
  });
});

test("the ledger keeps the OUT row and gains a reversing IN row", async () => {
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, { body: wasteOf(4, { inventory_batch_id: 500 }) });
    await call(server.cancelWasteEntryHandler, { params: { id: String(saved.body.id) }, body: { reason: "Reversed" } });
    const rows = (await db.query(
      "SELECT transaction_type, quantity, remarks FROM stock_transactions WHERE product_id = 10 ORDER BY id"
    )).rows;
    assert.equal(rows.length, 2, "the original is not deleted");
    assert.equal(rows[0].transaction_type, "OUT");
    assert.equal(rows[1].transaction_type, "IN");
    assert.equal(num(rows[1].quantity), 4);
    assert.match(rows[1].remarks, /cancelled/i);
  });
});

test("the register lists a cancelled entry rather than hiding it", () => {
  const start = SOURCE.indexOf('app.get("/waste-entries"');
  const register = SOURCE.slice(start, SOURCE.indexOf("});", start));
  assert.doesNotMatch(register, /waste_status/, "the register filters nothing: a correction nobody can see is one nobody trusts");
  assert.match(register, /cancelled_by_name/, "and it says who cancelled it");
});

test("every total that reads waste_entries excludes cancelled rows", () => {
  // The reason this change touched twelve queries. A cancelled waste that still counted as a loss
  // would be worse than no cancel at all: the stock would be back and the money would not.
  //
  // Two readers are deliberately left unfiltered, and both are "is this row referenced anywhere"
  // guards rather than totals -- a cancelled entry still points at its user and its product by
  // foreign key, so counting it is what stops either being removed out from under the row.
  const allowed = new Set(["WHERE created_by = $1", "WHERE product_id = $1"]);
  const lines = SOURCE.split("\n");
  const unfiltered = [];
  lines.forEach((line, index) => {
    if (!line.includes("FROM waste_entries")) return;
    const window = lines.slice(index, index + 5).join("\n");
    const where = window.split("\n").find((candidate) => / WHERE |^\s*WHERE /.test(candidate)) || "";
    if ([...allowed].some((pattern) => where.includes(pattern))) return;
    // The cancel handler's own lookup must find a cancelled row, to say "already cancelled".
    if (where.includes("WHERE id = $1 FOR UPDATE")) return;
    // The register, pinned by the test above.
    if (where.includes("WHERE we.branch_id = $1")) return;
    if (!window.includes("waste_status, 'ACTIVE') <> 'CANCELLED'")) unfiltered.push(index + 1);
  });
  assert.deepEqual(unfiltered, [], `these readers of waste_entries would still count a cancelled entry: lines ${unfiltered.join(", ")}`);
});

test("a weighing difference is a waste entry like any other: recordable by hand, and cancellable", async () => {
  // The type the lot auto-close writes (25 Dec 2026, `lotAutoClose.test.js`). Nothing about it is
  // special-cased in the register or the cancel: an entry of it takes stock out of the named lot and
  // gives it back when cancelled, exactly as DAAGI does.
  await withDatabase(async ({ db }) => {
    const saved = await call(server.createWasteEntryHandler, {
      body: wasteOf(0.04, { inventory_batch_id: 500, waste_type: "WEIGHING_DIFFERENCE" }),
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(saved.body.waste_type, "WEIGHING_DIFFERENCE");
    assert.equal(saved.body.auto_close_sale_id, null, "a hand-entered one belongs to no bill");
    assert.equal(num((await lot(db, 500)).remaining_qty), 9.96);

    const cancelled = await call(server.cancelWasteEntryHandler, {
      params: { id: String(saved.body.id) },
      body: { reason: "Weighed again" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(num((await lot(db, 500)).remaining_qty), 10);
  });
});
