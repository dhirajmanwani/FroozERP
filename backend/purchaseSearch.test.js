"use strict";

/** One search over every purchase (`purchaseSearch.js`): the request it reads, and the bills it picks. */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const purchaseSearch = require("./purchaseSearch");

test("no search, no dates: the plain newest list", () => {
  assert.equal(purchaseSearch.readPurchaseSearch({}), null);
  assert.equal(purchaseSearch.readPurchaseSearch({ search: "   " }), null);
});

test("search text is trimmed and capped; dates must be days, in order", () => {
  assert.deepEqual(purchaseSearch.readPurchaseSearch({ search: "  kela " }), { search: "kela", from: "", to: "" });
  assert.equal(purchaseSearch.readPurchaseSearch({ search: "x".repeat(200) }).search.length, purchaseSearch.MAX_SEARCH_LENGTH);
  assert.match(purchaseSearch.readPurchaseSearch({ from: "1/12/2026" }).error, /could not be read/);
  assert.match(purchaseSearch.readPurchaseSearch({ from: "2026-12-03", to: "2026-12-01" }).error, /starts \(2026-12-03\) after it ends/);
});

test("a typed % or _ is a letter, not a wildcard", () => {
  assert.equal(purchaseSearch.likePattern("50%_a"), "%50\\%\\_a%");
});

test("the clause numbers its parameters from where it is told, branch first", () => {
  const clause = purchaseSearch.purchaseSearchClause({ search: "#12", from: "2026-12-01", to: "" }, 7, 1);
  assert.deepEqual(clause.params, [7, "2026-12-01", "%#12%", 12]);
  assert.match(clause.sql, /^p\.branch_id = \$1 AND p\.purchase_date >= \$2::DATE AND \(/);
  assert.match(clause.sql, /p\.id = \$4/);
  assert.doesNotMatch(purchaseSearch.purchaseSearchClause({ search: "kela" }, 7).sql, /\bp\.id = \$/);
});

test("GET /purchases uses the search, keeps whole bills and the old list without one", () => {
  const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const route = server.slice(server.indexOf('app.get("/purchases"'), server.indexOf('app.post("/purchase"'));
  assert.match(route, /purchaseSearch\.readPurchaseSearch\(req\.query\)/);
  assert.match(route, /p\.id IN \(/, "a search picks bills, then returns every row of each");
  assert.match(route, /LIMIT \$\{purchaseSearch\.SEARCH_BILL_LIMIT\}/);
  assert.match(route, /searchClause \? "" : "LIMIT 250"/);
});

test("against Postgres: finds by fruit, supplier, firm, lot, bill number and id, cancelled too, in this branch only", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE suppliers (id SERIAL PRIMARY KEY, supplier_name TEXT, firm_name TEXT);
    CREATE TABLE products (id SERIAL PRIMARY KEY, product_name TEXT);
    CREATE TABLE purchases (id SERIAL PRIMARY KEY, branch_id INTEGER, supplier_id INTEGER, supplier_name TEXT,
      bill_number TEXT, lot_name TEXT, purchase_date DATE, purchase_status TEXT, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE purchase_items (id SERIAL PRIMARY KEY, purchase_id INTEGER, product_id INTEGER, lot_name TEXT, lot_size TEXT);
    CREATE TABLE inventory_batches (id SERIAL PRIMARY KEY, purchase_id INTEGER, lot_name TEXT, lot_size TEXT);
    INSERT INTO suppliers (supplier_name, firm_name) VALUES ('CHOTU', 'KMT Traders'), ('Ramesh', NULL);
    INSERT INTO products (product_name) VALUES ('Singhada'), ('Desi Kela'), ('Papaya');
    INSERT INTO purchases (branch_id, supplier_id, supplier_name, bill_number, purchase_date, purchase_status) VALUES
      (1, 1, 'CHOTU', 'K-77', '2026-12-01', 'ACTIVE'),
      (1, 2, 'Ramesh', NULL, '2026-12-02', 'CANCELLED'),
      (1, 2, 'Ramesh', '50%', '2026-11-20', 'ACTIVE'),
      (2, 1, 'CHOTU', NULL, '2026-12-01', 'ACTIVE');
    INSERT INTO purchase_items (purchase_id, product_id, lot_name, lot_size) VALUES
      (1, 1, 'S1', NULL), (1, 2, 'D1', 'Big'), (2, 2, 'D9', NULL), (3, 3, 'P1', NULL), (4, 2, 'X', NULL);
    INSERT INTO inventory_batches (purchase_id, lot_name, lot_size) VALUES (3, 'Old crate', 'Small');
  `);
  const ids = async (query) => {
    const clause = purchaseSearch.purchaseSearchClause(purchaseSearch.readPurchaseSearch(query), 1, 1);
    const result = await db.query(`SELECT p.id FROM purchases p WHERE ${clause.sql} ORDER BY p.purchase_date DESC, p.id DESC`, clause.params);
    return result.rows.map((row) => row.id);
  };
  assert.deepEqual(await ids({ search: "desi" }), [2, 1], "the fruit, cancelled bill included; branch 2 left out");
  assert.deepEqual(await ids({ search: "kmt" }), [1], "the supplier's firm");
  assert.deepEqual(await ids({ search: "chotu" }), [1]);
  assert.deepEqual(await ids({ search: "big" }), [1], "a grade on the item");
  assert.deepEqual(await ids({ search: "old crate" }), [3], "a lot name on the stock lot");
  assert.deepEqual(await ids({ search: "k-77" }), [1], "the supplier's bill number");
  assert.deepEqual(await ids({ search: "#3" }), [3], "the bill's own number");
  assert.deepEqual(await ids({ search: "50%" }), [3], "% matched as a letter");
  assert.deepEqual(await ids({ from: "2026-12-01", to: "2026-12-01" }), [1]);
  assert.deepEqual(await ids({ search: "kela", from: "2026-12-02" }), [2]);
  await db.close();
});
