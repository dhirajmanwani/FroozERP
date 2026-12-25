"use strict";

/**
 * Sales, sync push, stock-lot ids and sale rates: the fixes of the October 2026 audit.
 *
 * Behavioural where the code can be driven (a scripted client, or a route through
 * `routeAuthCoverage.loadServerApp()`); source-text where only a running Postgres could show it.
 * The savepoint and the retryable refusals are judged by a real Postgres in `saleReturns.test.js`,
 * which already has the rig.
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

const app = loadServerApp();
const {
  buildSalePayload,
  processSyncOperation,
  resolveServerEntityId,
  ensureProductEntrySchemaOnce,
  salesListWindow,
} = require("./server");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const normalise = (sql) => String(typeof sql === "object" && sql ? sql.text : sql || "").replace(/\s+/g, " ").trim();
const rows = (list) => ({ rows: list, rowCount: list.length });

/** The text of a top-level `const name = ...` up to the next top-level declaration. */
const bodyOf = (marker) => {
  const start = SOURCE.indexOf(marker);
  assert.ok(start >= 0, `${marker} must exist`);
  const next = SOURCE.slice(start + marker.length).search(/\n(?:const |let |function |app\.)/);
  return SOURCE.slice(start, next < 0 ? undefined : start + marker.length + next);
};

// ---------------------------------------------------------------------------------------------
// A desktop's product or lot id becomes the server's integer id
// ---------------------------------------------------------------------------------------------

const idClient = (globalIds) => {
  const statements = [];
  return {
    statements,
    query: async (sql, values) => {
      statements.push({ sql: normalise(sql), values });
      const match = /^SELECT id FROM (\w+) WHERE global_id = \$1 LIMIT 1$/.exec(normalise(sql));
      if (!match) throw new Error(`unexpected query: ${normalise(sql)}`);
      const id = globalIds[match[1]]?.[values[0]];
      return rows(id ? [{ id }] : []);
    },
  };
};

test("a lot id the desktop holds resolves to the server's id: integer, global id, alias", async () => {
  const client = idClient({ inventory_batches: { "offline-lot-7f3a": 31, "0b6c1e9e-1d2f-4a8e-9f00-3c1b2a4d5e6f": 32 } });
  assert.equal(await resolveServerEntityId(client, "inventory_batches", 42), 42);
  assert.equal(await resolveServerEntityId(client, "inventory_batches", "42"), 42);
  assert.equal(client.statements.length, 0, "an integer needs no lookup");
  assert.equal(await resolveServerEntityId(client, "inventory_batches", "offline-lot-7f3a"), 31);
  assert.equal(await resolveServerEntityId(client, "inventory_batches", "0b6c1e9e-1d2f-4a8e-9f00-3c1b2a4d5e6f"), 32);
  // The snapshot's synthesised form for a lot whose stored global id is a uuid.
  assert.equal(await resolveServerEntityId(client, "inventory_batches", "inventory-lot-16"), 16);
  assert.equal(await resolveServerEntityId(client, "inventory_batches", ""), null);
  assert.equal(await resolveServerEntityId(client, "inventory_batches", null), null);
});

test("a uuid that starts with digits is never read as that number", async () => {
  const client = idClient({ products: {} });
  assert.equal(await resolveServerEntityId(client, "products", "12ab34cd-0000-4000-8000-000000000000"), null);
  assert.equal(await resolveServerEntityId(client, "products", "12.5"), null);
  assert.equal(await resolveServerEntityId(client, "products", "product-12x"), null);
  assert.equal(await resolveServerEntityId(client, "products", "inventory-lot-12"), null, "a lot alias is not a product");
});

test("a stored global id wins over the alias it happens to look like", async () => {
  const client = idClient({ products: { "product-12": 77 } });
  assert.equal(await resolveServerEntityId(client, "products", "product-12"), 77);
  assert.equal(await resolveServerEntityId(client, "products", "product-13"), 13);
});

test("only products and lots can be resolved; the table name is never taken from a caller", async () => {
  await assert.rejects(resolveServerEntityId(idClient({}), "users", "1x"), /unsupported table/);
});

test("an offline bill from a lot the desktop knows by its global id reaches the lot, not a refusal", async () => {
  const statements = [];
  const client = {
    query: async (text, values) => {
      const sql = normalise(text);
      statements.push({ sql, values: values || [] });
      if (/^SELECT id FROM inventory_batches WHERE global_id = \$1/.test(sql)) {
        return rows(values[0] === "offline-lot-7f3a" ? [{ id: 16 }] : []);
      }
      if (/^SELECT id FROM products WHERE global_id = \$1/.test(sql)) return rows(values[0] === "product-apple" ? [{ id: 10 }] : []);
      if (/^SELECT id, product_id, remaining_qty, batch_status FROM inventory_batches/.test(sql)) {
        // Empty: stops the bill at the stock pre-check with a conflict, after the ids resolved.
        return rows([]);
      }
      return rows([]);
    },
  };
  const ack = await processSyncOperation(client, {
    operation_id: "op-offline-lot",
    entity_type: "pos_sale",
    entity_id: "invoice-offline-lot",
    operation_type: "UPSERT",
    payload: {
      invoice_global_id: "invoice-offline-lot",
      offline_invoice_ref: "OFF-1",
      items: [{ product_id: "product-apple", inventory_batch_id: "offline-lot-7f3a", quantity: 1, rate: 100 }],
    },
  }, { companyId: 1, branchId: 1, operationalLocationId: null, deviceId: "dev-1", assignmentGeneration: null, user: { id: 7 } });
  assert.notEqual(ack.message, "POS sale items require product, lot and quantity", "the lot was dropped as unreadable");
  const [lots] = statements.filter(({ sql }) => /^SELECT id, product_id, remaining_qty, batch_status/.test(sql));
  assert.deepEqual(lots.values[0], [16], "the server lot behind the desktop's id was asked for");
  // The conflict row is written after the operation is rolled back, so it survives the rollback.
  const order = statements.map(({ sql }) => sql);
  const rollbackAt = order.indexOf("ROLLBACK TO SAVEPOINT sync_operation");
  const conflictAt = order.findIndex((sql) => /^INSERT INTO sync_conflict_log/.test(sql));
  assert.equal(ack.status, "conflict");
  assert.ok(rollbackAt >= 0 && conflictAt > rollbackAt, "conflict row written after the rollback");
  assert.equal(Object.getOwnPropertySymbols(ack).length, 0, "the deferred write never reaches the ack");
});

test("the v3 lot routes and waste take the desktop's ids, never parseInt", () => {
  for (const marker of [
    "const updateInventoryLotHandler",
    "const addInventoryLotQuantityHandler",
    "const adjustInventoryLotHandler",
    "const deactivateInventoryLotHandler",
    "const reactivateInventoryLotHandler",
  ]) {
    const body = bodyOf(marker);
    assert.match(body, /const lotId = await resolveInventoryLotId\(client, req\.params\.lotId\)/, marker);
    assert.doesNotMatch(body, /parsePositiveInteger\(req\.params\.lotId\)/, marker);
  }
  assert.match(bodyOf("const createWasteEntryHandler"), /const productId = await resolveProductId\(client, req\.body\.product_id\)/);
  assert.match(bodyOf("const normalizeSyncSaleItems"), /await resolveInventoryLotId\(client, item\.inventory_batch_id \|\| item\.lot_id\)/);
});

test("GET /inventory returns each lot's global id, so the desktop files it under one id", () => {
  assert.match(bodyOf("const stockInventorySelectSql"), /\n\s*ib\.global_id,/);
});

// ---------------------------------------------------------------------------------------------
// Rates on a recorded bill: 0 is a rate, and a kept rate is not an override
// ---------------------------------------------------------------------------------------------

const rateClient = ({ productRate = "100.00" } = {}) => ({
  query: async (text, values) => {
    const sql = normalise(text);
    if (/FROM customers WHERE id = \$1/.test(sql)) return rows([{ id: 5, customer_name: "Walk-in", active: true }]);
    if (/FROM products WHERE id = ANY/.test(sql)) {
      return rows(values[0].map((id) => ({ id, product_name: `P${id}`, selling_rate: productRate, unit: "KG" })));
    }
    if (/^SELECT id, remaining_qty, COALESCE\(effective_cost_per_unit/.test(sql) || /FROM inventory_batches WHERE product_id = \$1/.test(sql)) {
      return rows([{ id: values[2] || 16, remaining_qty: "50", purchase_rate: "60", purchase_bill_status: "BILL_COMPLETED", temporary_sale_rate: "0", lot_name: "L", lot_size: null }]);
    }
    return rows([]);
  },
});

const recordedBill = (items, extra = {}) => buildSalePayload(rateClient(extra.client), {
  items,
  branchId: 1,
  createdBy: 7,
  customer: { account_id: 5 },
  invoiceDiscount: 0,
  payments: extra.payments,
  allowRateOverride: false,
  invoiceDiscountMode: "AS_BILLED",
  billDate: "2026-10-01",
  companyId: 1,
  ...extra.options,
});

const freeLine = { product_id: 10, inventory_batch_id: 16, quantity: 1, discount_amount: 0, selling_rate: 0 };
const paidLine = { product_id: 11, inventory_batch_id: 17, quantity: 1, discount_amount: 0, selling_rate: 100 };

test("a line billed at 0 stays 0 where the POS allowed it, and is not re-priced at the default rate", async () => {
  const result = await recordedBill([freeLine, paidLine], {
    payments: [{ mode: "CASH", amount: 100 }],
    options: { allowRateOverride: true, allowZeroRate: true },
  });
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  assert.equal(result.invoiceItems[0].sellingRate, 0);
  assert.equal(result.invoiceItems[0].grossAmount, 0);
  assert.equal(result.totalAmount, 100);
});

test("a 0 the caller did not allow is refused by name, never silently billed at the default rate", async () => {
  const result = await recordedBill([freeLine, paidLine], {
    payments: [{ mode: "CASH", amount: 200 }],
    options: { allowRateOverride: true },
  });
  assert.equal(result.error?.status, 400);
  assert.match(result.error.message, /zero sale rate/i);
});

test("an edited line already billed at 0 may stay 0 for any editor", async () => {
  const result = await recordedBill([freeLine, paidLine], {
    payments: [{ mode: "CASH", amount: 100 }],
    options: { priorSaleItems: [{ id: 1, product_id: 10, selling_rate: "0.00", manual_rate_override: true }] },
  });
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  assert.equal(result.invoiceItems[0].sellingRate, 0);
});

test("allowZeroRate covers only a line that carried an explicit 0; a missing, null, blank or non-number rate takes the default", async () => {
  for (const missing of [undefined, null, "", "  ", false, "abc", [], {}]) {
    const line = { ...paidLine };
    if (missing === undefined) delete line.selling_rate;
    else line.selling_rate = missing;
    const result = await recordedBill([line], { payments: [{ mode: "CASH", amount: 100 }], options: { allowRateOverride: true, allowZeroRate: true } });
    assert.equal(result.error, undefined, `${JSON.stringify(missing)}: ${JSON.stringify(result.error)}`);
    assert.equal(result.invoiceItems[0].sellingRate, 100, `${JSON.stringify(missing)} must not bill the line free`);
  }
  for (const zero of [0, "0", "0.00"]) {
    const result = await recordedBill([{ ...freeLine, selling_rate: zero }, paidLine], { payments: [{ mode: "CASH", amount: 100 }], options: { allowRateOverride: true, allowZeroRate: true } });
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.invoiceItems[0].sellingRate, 0, `${JSON.stringify(zero)} is an explicit 0`);
  }
});

/**
 * A bill already handed over is not refused because its product or customer was switched off
 * afterwards (BE-1). The product and customer reads run against a real Postgres, so the predicate
 * is judged the way the database would judge it, not by its text.
 */
const inactiveMasterClient = async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE products (id INTEGER PRIMARY KEY, product_name TEXT, selling_rate NUMERIC, unit TEXT, active BOOLEAN, deleted_at TIMESTAMP, category_id INTEGER, category TEXT);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, customer_name TEXT, active BOOLEAN, company_id INTEGER);
    INSERT INTO products VALUES (11, 'Mango', 100, 'KG', FALSE, CURRENT_TIMESTAMP, NULL, NULL);
    INSERT INTO customers VALUES (5, 'Ravi', FALSE, 1), (6, 'Sita', TRUE, NULL), (7, 'Other shop', FALSE, 2);
  `);
  const fallback = rateClient();
  return {
    db,
    query: async (text, values) => {
      const sql = normalise(text);
      if (/FROM products WHERE id = ANY/.test(sql) || /FROM customers WHERE id = \$1/.test(sql)) return db.query(sql, values);
      return fallback.query(text, values);
    },
  };
};

test("a desktop bill naming a product and a customer switched off since is recorded, the checkout stays strict", async () => {
  const client = await inactiveMasterClient();
  try {
    const bill = (options) => buildSalePayload(client, {
      items: [paidLine], branchId: 1, createdBy: 7, customer: { account_id: 5 }, invoiceDiscount: 0,
      payments: [{ mode: "CASH", amount: 100 }], allowRateOverride: true, invoiceDiscountMode: "AS_BILLED",
      billDate: "2026-10-01", companyId: 1, ...options,
    });
    const strict = await bill({});
    assert.equal(strict.error?.status, 400, "the checkout still refuses a switched-off customer");
    const strictProduct = await bill({ customer: { account_id: 6 } });
    assert.equal(strictProduct.error?.status, 404, "and a switched-off product");
    const recorded = await bill({ allowInactiveProducts: true });
    assert.equal(recorded.error, undefined, JSON.stringify(recorded.error));
    assert.equal(recorded.customerName, "Ravi");
    assert.equal(recorded.invoiceItems[0].productId, 11);
    assert.equal(recorded.totalAmount, 100);
    // Switched off is allowed on this path; another company's customer is not.
    const foreign = await bill({ allowInactiveProducts: true, customer: { account_id: 7 } });
    assert.equal(foreign.error?.status, 400, "another shop's customer is not this shop's bill");
  } finally {
    await client.db.close();
  }
});

test("only the sync path records a switched-off product, and a missing one is held as a conflict, not rejected", () => {
  assert.equal(SOURCE.split("allowInactiveProducts: true").length - 1, 1, "exactly one caller opts in");
  const body = bodyOf("const processPosSaleFoundationOperation");
  assert.match(body, /allowInactiveProducts: true/);
  assert.match(body, /salePayload\.error\.status === 409 \|\| salePayload\.error\.status === 404\) \{\s*return conflict\(/);
});

test("a blank rate is not a rate: the default applies, as before", async () => {
  const result = await recordedBill([{ ...paidLine, selling_rate: "" }], { payments: [{ mode: "CASH", amount: 100 }] });
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  assert.equal(result.invoiceItems[0].sellingRate, 100);
  assert.equal(result.invoiceItems[0].manualRateOverride, false);
});

test("a Cashier's edit that keeps the billed rate is not refused because today's rate moved", async () => {
  // Billed at 90 yesterday; the product is 100 today. The Cashier only fixes the customer.
  const line = { ...paidLine, selling_rate: 90 };
  const prior = [{ id: 1, product_id: 11, selling_rate: "90.00", manual_rate_override: false }];
  const kept = await recordedBill([line], { payments: [{ mode: "CASH", amount: 90 }], options: { priorSaleItems: prior } });
  assert.equal(kept.error, undefined, JSON.stringify(kept.error));
  assert.equal(kept.invoiceItems[0].keptBilledRate, true);
  assert.equal(kept.invoiceItems[0].manualRateOverride, false, "the line's stored override flag is kept, not re-derived");

  // A rate the bill never carried is still an override, and still needs the permission.
  const changed = await recordedBill([{ ...paidLine, selling_rate: 85 }], { payments: [{ mode: "CASH", amount: 85 }], options: { priorSaleItems: prior } });
  assert.equal(changed.error?.status, 403);
});

test("both edit paths pass the stored lines, honour manual_pos_rate_override, and gate 0 on Owner/Admin", () => {
  for (const marker of ["const updateSaleHandler", "const processPosSaleEditOperation"]) {
    const body = bodyOf(marker);
    assert.match(body, /priorSaleItems: oldSnapshot\.items/, marker);
    assert.match(body, /allowRateOverride: \["Owner", "Admin"\]\.includes\(editor\.role_name\)\s*\|\| Boolean\(await getPermissionUser\(editor\.id, "manual_pos_rate_override"/, marker);
    assert.match(body, /allowZeroRate: \["Owner", "Admin"\]\.includes\(editor\.role_name\)/, marker);
  }
  assert.match(bodyOf("const processPosSaleFoundationOperation"), /allowZeroRate: true/);
  assert.match(bodyOf("const updateSaleHandler"), /if \(item\.manualRateOverride && !item\.keptBilledRate\)/);
});

// ---------------------------------------------------------------------------------------------
// Edits never record CREDIT as money received
// ---------------------------------------------------------------------------------------------

test("both edit paths leave CREDIT out of the payment rows, as a new bill does", () => {
  for (const marker of ["const updateSaleHandler", "const processPosSaleEditOperation"]) {
    const body = bodyOf(marker);
    assert.match(body, /for \(const payment of salePayload\.payments\.filter\(\(entry\) => entry\.mode !== "CREDIT"\)\)/, marker);
    assert.doesNotMatch(body, /for \(const payment of salePayload\.payments\) \{/, marker);
  }
});

// ---------------------------------------------------------------------------------------------
// Which bills a caller may see, edit or cancel
// ---------------------------------------------------------------------------------------------

test("edit and cancel find a bill by company and branch, not by this counter", () => {
  for (const [marker, actor] of [["const updateSaleHandler", "editor"], ["const cancelSaleHandler", "canceller"]]) {
    // Company-wide for Owner/Admin, decided from the role the database returned for the actor.
    assert.match(bodyOf(marker), new RegExp(`saleScopeIsCompanyWide\\(${actor}\\.role_name\\)`), marker);
    // The change is published where the bill lives, and its lines draw from the bill's own counter.
    assert.match(bodyOf(marker), /branchId: currentSale\.branch_id,\s*operationalLocationId: currentSale\.operational_location_id \|\| null,/, marker);
    const lock = /const saleLockResult = await client\.query\(\s*`([\s\S]*?)`/.exec(bodyOf(marker))?.[1] || "";
    assert.match(lock, /AND \$\{saleBranchScopeSql\("branch_id", "\$2", "\$3", "\$4"\)\}/, marker);
    assert.match(lock, /company_id IS NULL OR company_id = \$3/, marker);
    assert.doesNotMatch(lock, /operational_location_id/, `${marker}: another counter's bill is this shop's bill`);
  }
});

const tokenFor = () => issueDeviceSession({ userId: 7, deviceId: "FZDEV-SALES-SCOPE", companyId: 1, branchId: 3, role: "Owner", secret: TEST_SIGNING_KEY });

const call = async (method, url, answer = () => undefined) => {
  const statements = [];
  const respond = (sql, values) => {
    const text = normalise(sql);
    statements.push({ sql: text, values: values || [] });
    const scripted = answer(text, values || []);
    return scripted === undefined ? rows([]) : scripted;
  };
  setQueryResponder(respond);
  setConnectionResponder(() => ({ query: async (sql, values) => respond(sql, values), release: () => {} }));
  try {
    const response = await probe(app, method, url, { authorization: `Bearer ${tokenFor()}`, "content-type": "application/json" });
    return { response, statements };
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
  }
};

const ROLE_SQL = /^SELECT r\.role_name FROM users u JOIN roles r ON r\.id = u\.role_id WHERE u\.id = \$1 AND u\.active = TRUE$/;
const asRole = (role) => (sql) => (ROLE_SQL.test(sql) ? rows(role ? [{ role_name: role }] : []) : undefined);

/**
 * GET /sales/:id against a real Postgres: branch 3 (the session's) and branch 4 belong to company 1,
 * branch 9 to company 2. Bill 55 is in branch 4, bill 66 in branch 9.
 */
const openBill = async (saleId, role) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE branches (id INTEGER PRIMARY KEY, company_id INTEGER, branch_name TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);
      CREATE TABLE sales (id INTEGER PRIMARY KEY, branch_id INTEGER, created_by INTEGER, invoice_no TEXT);
      INSERT INTO branches VALUES (3, 1, 'Main'), (4, 1, 'Second'), (9, 2, 'Other company');
      INSERT INTO sales VALUES (55, 4, NULL, 'FZ-55'), (66, 9, NULL, 'FZ-66');
    `);
    const lookups = [];
    const pending = [];
    const result = await call("GET", `/sales/${saleId}`, (sql, values) => {
      if (ROLE_SQL.test(sql)) return rows(role ? [{ role_name: role }] : []);
      if (/FROM sales s LEFT JOIN branches b/.test(sql)) {
        lookups.push({ sql, values });
        const answer = db.query(sql, values);
        pending.push(answer);
        return answer;
      }
      return undefined;
    });
    await Promise.all(pending);
    return { ...result, lookups };
  } finally {
    await db.close();
  }
};

test("GET /sales/:id: a Cashier opens only their own branch's bill", async () => {
  const { response, lookups } = await openBill(55, "Cashier");
  assert.equal(response.status, 404);
  assert.deepEqual(lookups[0].values, [55, 3, 1, false]);
});

test("GET /sales/:id: an Owner opens another branch's bill of the company, as the ledger lists it", async () => {
  const { response } = await openBill(55, "Owner");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.invoice_no, "FZ-55");
  assert.equal((await openBill(55, "Admin")).response.status, 200);
});

test("GET /sales/:id: not even an Owner opens another company's bill", async () => {
  const { response } = await openBill(66, "Owner");
  assert.equal(response.status, 404);
});

test("GET /sales/:id: no role found is branch scope, never company scope", async () => {
  const { response, statements } = await call("GET", "/sales/55");
  assert.equal(response.status, 404);
  const [sale] = statements.filter(({ sql }) => /FROM sales s LEFT JOIN branches b/.test(sql));
  assert.match(sale.sql, /WHERE s\.id = \$1 AND \(s\.branch_id = \$2 OR \(\$4::BOOLEAN AND s\.branch_id IN \(SELECT id FROM branches WHERE company_id = \$3\)\)\)/);
  assert.deepEqual(sale.values, [55, 3, 1, false]);
  assert.equal(statements.filter(({ sql }) => /FROM sale_items si/.test(sql)).length, 0, "no lines read for a bill not found");
});

test("GET /sales/:id/audit: branch scope for a Cashier, company scope for an Owner", async () => {
  for (const [role, companyWide] of [["Cashier", false], ["Owner", true]]) {
    const { response, statements } = await call("GET", "/sales/55/audit", asRole(role));
    assert.equal(response.status, 200);
    const [audit] = statements.filter(({ sql }) => /FROM sale_audit_trail sat/.test(sql));
    assert.match(audit.sql, /JOIN sales s ON s\.id = sat\.sale_id/);
    assert.match(audit.sql, /AND \(s\.branch_id = \$2 OR \(\$4::BOOLEAN AND s\.branch_id IN \(SELECT id FROM branches WHERE company_id = \$3\)\)\)/);
    assert.deepEqual(audit.values, [55, 3, 1, companyWide], role);
  }
});

// ---------------------------------------------------------------------------------------------
// Master data reaches every branch; product-schema DDL runs once
// ---------------------------------------------------------------------------------------------

test("Product Master and category changes are logged to every branch, anchored on the caller's", () => {
  const masterChanges = [...SOURCE.matchAll(/await (logSyncChange|logMasterDataSyncChange)\(client, \{\s*branchId: ([^\n]*)\n\s*entityType: (sellingRateChanged \? )?"(product|product_category|sale_rate)"/g)];
  const perBranchOnly = masterChanges.filter((match) => match[1] === "logSyncChange");
  assert.equal(perBranchOnly.length, 0, `master data logged to one branch only: ${perBranchOnly.map((m) => m[0].split("\n")[1]).join("; ")}`);
  for (const match of masterChanges.filter((m) => m[1] === "logMasterDataSyncChange")) {
    assert.doesNotMatch(match[2], /parsePositiveInteger\(branch_id\)|^1,/, "the anchor is never a branch the request names");
  }
  const helper = bodyOf("const logMasterDataSyncChange");
  assert.match(helper, /WHERE company_id = \(SELECT company_id FROM branches WHERE id = \$1\)/);
  assert.match(helper, /active IS DISTINCT FROM FALSE/);
});

test("product-schema DDL runs once per process for request paths; concurrent callers share it; a failure retries", async () => {
  let ddlRuns = 0;
  let fail = true;
  setQueryResponder((sql) => {
    if (/CREATE TABLE IF NOT EXISTS product_categories/.test(normalise(sql))) {
      ddlRuns += 1;
      if (fail) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    }
    return rows([]);
  });
  try {
    await assert.rejects(ensureProductEntrySchemaOnce(), /deadlock/);
    fail = false;
    await Promise.all([ensureProductEntrySchemaOnce(), ensureProductEntrySchemaOnce()]);
    await ensureProductEntrySchemaOnce();
    assert.equal(ddlRuns, 2, "one failed run, then exactly one shared successful run");
  } finally {
    clearQueryResponder();
  }
  for (const marker of ['app.get("/products"', "const listProductCategoriesHandler"]) {
    const start = SOURCE.indexOf(marker);
    assert.match(SOURCE.slice(start, start + 200), /await ensureProductEntrySchemaOnce\(\)/, marker);
  }
  assert.equal((SOURCE.match(/await ensureProductEntrySchema\(/g) || []).length, 1, "only startup runs the DDL directly");
});

// ---------------------------------------------------------------------------------------------
// An edit keeps the bill in its own branch; a purchase's new rate reaches every branch
// ---------------------------------------------------------------------------------------------

test("both edit paths take the bill's branch from the locked row, never from the request", () => {
  for (const marker of ["const updateSaleHandler", "const processPosSaleEditOperation"]) {
    const body = bodyOf(marker);
    const build = /await buildSalePayload\(client, \{([\s\S]*?)\n\s*\}\);/.exec(body)?.[1] || "";
    assert.match(build, /\n\s*branchId: currentSale\.branch_id,/, marker);
    assert.doesNotMatch(body.replace(/\/\/[^\n]*/g, ""), /req\.body\.branch_id|invoice\.branch_id/, `${marker} reads a branch the caller wrote`);
  }
});

test("a purchase's temporary product rate is logged to every active branch of the company", () => {
  const body = bodyOf("const createPurchaseBillHandler");
  const rateChange = /await (logSyncChange|logMasterDataSyncChange)\(client, \{\s*branchId: ([^\n]*)\n\s*entityType: "sale_rate"/.exec(body);
  assert.ok(rateChange, "the purchase path publishes the product rate");
  assert.equal(rateChange[1], "logMasterDataSyncChange");
  assert.match(rateChange[2], /^context\?\.branch_id \|\| req\.auth\.branchId/, "anchored on the caller's branch first");
  const leftovers = [...SOURCE.matchAll(/await logSyncChange\(client, \{\s*branchId: [^\n]*\n\s*entityType: (sellingRateChanged \? )?"(product|product_category|sale_rate)"/g)];
  assert.deepEqual(leftovers.map((match) => match[0]), [], "no master-data change is logged to one branch only");
});

// ---------------------------------------------------------------------------------------------
// The dashboard: a tile that could not be loaded is null and named, never ₹0
// ---------------------------------------------------------------------------------------------

const dashboardCall = (failing) => call("GET", "/dashboard-metrics", (sql) => {
  if (/role_permission_settings/i.test(sql)) {
    return rows([{ id: 7, full_name: "Rig Owner", username: "rig", branch_id: 3, role_name: "Owner", permissions: { dashboard: true } }]);
  }
  if (failing.test(sql)) throw Object.assign(new Error("relation does not exist"), { code: "42P01" });
  if (/AS value/.test(sql)) return rows([{ value: "0" }]);
  return undefined;
});

test("GET /dashboard-metrics: a failed tile comes back null and named in failed_metrics, the rest as figures", async () => {
  // `$2::date`: the shop's day as a parameter, not the database's UTC `CURRENT_DATE`.
  const { response } = await dashboardCall(/FROM expenses WHERE branch_id = \$1 AND expense_date = \$2::date/);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.todayExpenses, null, "a failed read is not a quiet day");
  assert.deepEqual(response.body.failed_metrics, ["todayExpenses"]);
  assert.equal(response.body.todaySales, 0, "a real 0 is still 0");
  assert.equal(response.body.stockValue, 0);
});

test("GET /dashboard-metrics: an unknown stock value or monthly waste makes the waste percentage unknown too", async () => {
  const { response } = await dashboardCall(/FROM inventory_batches WHERE branch_id = \$1 AND COALESCE\(batch_status/);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.stockValue, null);
  assert.equal(response.body.wastePercentage, null);
  assert.deepEqual([...response.body.failed_metrics].sort(), ["stockValue", "wastePercentage"]);
});

test("GET /dashboard-metrics: nothing failed, nothing named", async () => {
  const { response } = await dashboardCall(/^$a/);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.failed_metrics, []);
  for (const [key, value] of Object.entries(response.body)) {
    if (key !== "failed_metrics") assert.equal(typeof value, "number", key);
  }
});

test("no dashboard path turns a failed figure back into 0", () => {
  const metric = bodyOf("const readDashboardMetric");
  assert.doesNotMatch(metric, /return 0;/);
  assert.match(metric, /return null;/);
  assert.doesNotMatch(bodyOf("const readDashboardOutstanding"), /return 0;/);
  // The analytics bundle's fallback for a summary that could not be built is all-unknown.
  assert.match(bodyOf("const dashboardAnalyticsFallbacks"), /UNKNOWN_DASHBOARD_SUMMARY,/);
  assert.match(bodyOf("const buildDashboardInsights"), /Supplier outstanding could not be loaded\./);
  assert.match(SOURCE, /customer_receivables: metrics\.customerOutstanding === null \? null :/);
  assert.match(SOURCE, /supplier_payables: metrics\.supplierOutstanding === null \? null :/);
});

// ---------------------------------------------------------------------------------------------
// GET /sales: an optional window by date, and the ids a counter files a cached bill under
// ---------------------------------------------------------------------------------------------

test("GET /sales window: days counts back from the India day, date_from wins, nothing means everything", () => {
  assert.deepEqual(salesListWindow({}, "2026-10-24"), { dateFrom: null });
  assert.deepEqual(salesListWindow({ days: "" }, "2026-10-24"), { dateFrom: null });
  assert.deepEqual(salesListWindow({ days: "30" }, "2026-10-24"), { dateFrom: "2026-09-25" }, "today and the 29 days before it");
  assert.deepEqual(salesListWindow({ days: "1" }, "2026-03-01"), { dateFrom: "2026-03-01" });
  assert.deepEqual(salesListWindow({ days: "30", date_from: "2026-01-01" }, "2026-10-24"), { dateFrom: "2026-01-01" });
  for (const bad of [{ days: "0" }, { days: "-3" }, { days: "3.5" }, { days: "abc" }, { days: "3651" }, { date_from: "24/10/2026" }, { date_from: "2026-13-45" }]) {
    assert.ok(salesListWindow(bad, "2026-10-24").error, JSON.stringify(bad));
  }
});

test("GET /sales with no window runs the same unbounded read; with one it filters by sale date; a bad one reads nothing", async () => {
  const listRead = ({ sql }) => /FROM sales s LEFT JOIN customers c/.test(sql);
  const plain = await call("GET", "/sales");
  assert.equal(plain.response.status, 200, JSON.stringify(plain.response.body));
  const [unbounded] = plain.statements.filter(listRead);
  assert.deepEqual(unbounded.values, [3]);
  assert.doesNotMatch(unbounded.sql, /sale_date >=/);
  // The desktop sign-in cache files a row without `global_id` as `cloud-sale-<id>` and skips it
  // when the counter already holds that bill (local_db.rs). Sending `global_id` here would make it
  // overwrite the counter's own synced bill with this thinner list row instead.
  assert.doesNotMatch(unbounded.sql, /global_id|offline_invoice_ref/, "the list must not hand the desktop cache a bill's own id");

  const windowed = await call("GET", "/sales?date_from=2026-09-25");
  assert.equal(windowed.response.status, 200);
  const [bounded] = windowed.statements.filter(listRead);
  assert.deepEqual(bounded.values, [3, "2026-09-25"]);
  assert.match(bounded.sql, /WHERE s\.branch_id = \$1 AND s\.sale_date >= \$2::DATE GROUP BY/);

  const bad = await call("GET", "/sales?days=lots");
  assert.equal(bad.response.status, 400);
  assert.equal(bad.response.body.code, "SALES_WINDOW_INVALID");
  assert.equal(bad.statements.filter(listRead).length, 0);
});

test("a resend answered from the processed store carries the first answer's bill id and invoice number", async () => {
  // DT-5: the stored ack came back without `result_payload`, and the counter overwrote the bill's
  // cloud invoice number with nothing.
  const client = {
    query: async (text) => {
      if (/FROM sync_processed_operations WHERE operation_id = \$1/.test(normalise(text))) {
        return rows([{
          operation_id: "op-resend", result_status: "accepted", processed_at: "2026-10-24T05:00:00.000Z",
          result_payload: { status: "accepted", server_entity_version: 1, result_payload: { sale_id: 9, invoice_no: "INV-9", offline_invoice_ref: "OFF-1" } },
        }]);
      }
      throw new Error(`unexpected query: ${normalise(text)}`);
    },
  };
  const ack = await processSyncOperation(client, {
    operation_id: "op-resend", entity_type: "pos_sale", entity_id: "invoice-1", operation_type: "UPSERT", payload: {},
  }, { companyId: 1, branchId: 1, operationalLocationId: null, deviceId: "dev-1", assignmentGeneration: null, user: { id: 7 } });
  assert.equal(ack.status, "accepted");
  assert.deepEqual(ack.result_payload, { sale_id: 9, invoice_no: "INV-9", offline_invoice_ref: "OFF-1" });
});

/**
 * A pushed bill is priced twice: once by the counter, which prints it, and once by the cloud,
 * which saves it. Only the cloud's figure is in `sales`, and only `sales` is read by the reports,
 * the statements and the ledger. The change the cloud publishes to the other counters must
 * therefore carry the cloud's figure -- it carried the pusher's, because the device's payload was
 * spread under the saved row and the two name the same money differently, so the device's names
 * survived. The next counter then stored the printed figure, and its Dashboard disagreed with
 * Sales History on the same bills for ever (2026-12-18: 23 bills, 18,663.77 against 18,646.01).
 */
test("a published pos_sale change carries the cloud's money, not the pushing counter's", () => {
  const { withoutDeviceDeclaredTotals, DEVICE_DECLARED_SALE_TOTAL_KEYS } = require("./server");
  const devicePayload = {
    offline_invoice_ref: "OFF-77",
    net_total: 1000,
    gross_total: 1000,
    item_discount_total: 0,
    bill_discount_total: 0,
    tax_total: 0,
    other_charges: [{ charge_name: "Delivery", amount: 20 }],
    items: [{ product_id: 3 }],
  };
  const savedRow = {
    id: 77,
    total_amount: 1017.76,
    gross_amount: 1000,
    item_discount_amount: 0,
    invoice_discount_amount: 0,
    tax_amount: 0,
  };
  const published = { ...withoutDeviceDeclaredTotals(devicePayload), ...savedRow };

  // Not one of the counter's five money keys is left to win over the saved row's.
  for (const key of DEVICE_DECLARED_SALE_TOTAL_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(published, key), false, `${key} must not be published`);
  }
  assert.equal(published.total_amount, 1017.76);
  // Everything else the counter sent is untouched: the charge lines are the bill's and a device
  // reading this change still needs them.
  assert.deepEqual(published.other_charges, [{ charge_name: "Delivery", amount: 20 }]);
  assert.equal(published.offline_invoice_ref, "OFF-77");
  assert.deepEqual(published.items, [{ product_id: 3 }]);
  // The helper does not mutate what it was given.
  assert.equal(devicePayload.net_total, 1000);
});

test("every published pos_sale change strips the counter's declared totals", () => {
  // Three paths publish a pos_sale change built from a device payload -- create, edit and cancel
  // during a sync push. A fourth added later without the guard would reintroduce the whole defect,
  // silently, so the call count and the absence of a raw spread are both pinned.
  const calls = SOURCE.match(/withoutDeviceDeclaredTotals\(/g) || [];
  assert.equal(calls.length, 3, `expected the three callers, saw ${calls.length}`);
  assert.doesNotMatch(
    SOURCE,
    /payload: \{ \.\.\.\(?payload[\s\S]{0,20}\.\.\./,
    "a published change still spreads a raw device payload under the saved row",
  );
});

/**
 * One lot on two lines: refused while a cart is being built, accepted once the bill exists.
 *
 * 25 Dec 2026. A counter's bill sat in the sync queue, refused three times, because the cashier
 * had changed one line's rate by hand and then tapped the same lot again -- the device merges by
 * product, lot AND rate, the cloud reads product and lot alone. The money and the stock were both
 * right and the bill could never arrive.
 */
const duplicateLotItems = () => ([
  { product_id: 4, inventory_batch_id: 11, quantity: 2, discount_amount: 0, selling_rate: 60 },
  { product_id: 4, inventory_batch_id: 11, quantity: 1, discount_amount: 0, selling_rate: 48 },
]);

test("the browser checkout still refuses one lot on two plain lines", async () => {
  const result = await buildSalePayload({}, {
    items: duplicateLotItems(),
    branchId: 1,
    createdBy: 1,
  });
  assert.equal(result.error?.status, 400);
  assert.equal(result.error?.message, "Combine duplicate product lots into one cart item");
});

test("a bill already handed to the customer is not refused for it", async () => {
  let reached = false;
  const client = {
    query: async () => {
      reached = true;
      throw new Error("stop-after-the-duplicate-check");
    },
  };
  let result = null;
  try {
    result = await buildSalePayload(client, {
      items: duplicateLotItems(),
      branchId: 1,
      createdBy: 1,
      customer: { account_id: 7 },
      allowDuplicateLotLines: true,
    });
  } catch (error) {
    assert.match(error.message, /stop-after-the-duplicate-check/);
  }
  assert.equal(reached, true, "the duplicate check must no longer stop the sync path");
  assert.notEqual(result?.error?.message, "Combine duplicate product lots into one cart item");
});

test("the relaxation is the sync path's alone, and both sync call sites take it", () => {
  const signature = bodyOf("const buildSalePayload = async (");
  assert.match(signature, /allowDuplicateLotLines = false/, "it must default to refusing");
  const callSites = SOURCE.split("allowDuplicateLotLines: true").length - 1;
  assert.equal(callSites, 2, "the offline bill and the offline edit, and nothing else");
});

test("a combo's lines were always exempt, and still are", () => {
  const body = bodyOf("const buildSalePayload = async (");
  assert.match(body, /parsedItems\.filter\(\(item\) => !item\.combo\)/);
});
