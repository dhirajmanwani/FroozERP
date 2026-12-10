"use strict";

/**
 * "No mandi tax on this one" -- the owner's tick, on a purchase and on a sale (10 Dec 2026).
 *
 * ## Why a stored flag and not just a zero
 *
 * Mandi tax is worked out here from the shop's own rules and never from a number the app sends,
 * which is right: a client-supplied tax is a client-supplied discount. But it left the owner no way
 * to say "not on this bill", and some purchases genuinely carry none. The owner: "ek aur chiz mandi
 * tax lagega ya nhi lagega ye optional banao ek tick box laga skte he".
 *
 * Obeying the tick once is not enough, because the money of a bill is worked out more than once.
 * A credit purchase arrives with no rate, and the rate is typed in the evening -- that reprices the
 * whole bill. Editing a bill reprices it. Joining it to the day's bill reprices it. Each of those
 * runs the tax rules afresh, so a bill billed without mandi tax would quietly have the tax added
 * back the next time anything about it was saved. Hence `mandi_tax_exempt` on the row: it tells a
 * deliberate zero from a zero the rules happened to produce, and every repricing path reads it.
 *
 * What is pinned here, against the real schema (`initializeDatabase()`'s SQL and then every
 * registered cloud migration, applied to PGlite):
 *   - without the tick, the rule's tax is charged, as before;
 *   - with the tick, the bill carries no mandi tax and is marked exempt, and the gross drops by
 *     exactly the tax -- nothing else about the bill moves;
 *   - the evening rate entry on an exempt bill keeps it exempt, although that screen sends no tick;
 *   - an edit that does send `false` turns the tax back on, so the tick is not a one-way door;
 *   - the tick can only ever take tax off: with no rule to charge, it adds none and invents none.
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

/** The SQL `initializeDatabase()` runs, then every cloud migration, as the runner applies them. */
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

/** One supplier, one fruit, and a 6% mandi tax on local purchases. */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (40, 'Mandi Traders', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150);
  DELETE FROM mandi_tax_rules;
  INSERT INTO mandi_tax_rules (origin_type, tax_percent, active) VALUES ('LOCAL', 6, TRUE);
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
    await db.exec("UPDATE products SET global_id = 'product-' || id WHERE global_id IS NULL");
    const location = (await db.query(
      "SELECT id FROM operational_locations WHERE company_id = 1 AND branch_id = 1 ORDER BY id LIMIT 1"
    )).rows[0] || (await db.query(
      `INSERT INTO operational_locations (company_id, branch_id, location_code, location_name, is_default)
       VALUES (1, 1, 'MAIN', 'Main counter', TRUE) RETURNING id`
    )).rows[0];
    return await run({
      db,
      context: {
        company_id: 1,
        branch_id: 1,
        operational_location_id: location.id,
        device_id: "FZDEV-MANDI-TAX-TICK",
        user_id: 1,
        assignment_generation: 1,
      },
    });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationCounter = 0;

const save = async (context, body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.createPurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1 },
    body: { idempotency_key: `mandi-tax-tick-test-${operationCounter}`, ...body },
    params: {},
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** Correct a saved bill, as the edit screen and the evening rate entry both do. */
const edit = async (context, id, body) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  operationCounter += 1;
  await server.updatePurchaseHandler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: { idempotency_key: `mandi-tax-tick-edit-${operationCounter}`, ...body },
    params: { id: String(id) },
    headers: {},
    v3OperationalContext: context,
  }, res);
  return { status: statusCode, body: payload };
};

/** 10 kg Apple at 100 on credit, with 50 of freight so the gross is not the basic. */
const purchase = (extra = {}) => ({
  branch_id: 1,
  supplier_id: 40,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-12-10",
  freight_charges: 50,
  labour_charges: 0,
  other_charges: 0,
  paid_amount: 0,
  payment_date: null,
  purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
  ...extra,
});

const bill = async (db, id) => (await db.query("SELECT * FROM purchases WHERE id = $1", [id])).rows[0];

test("without the tick, the shop's mandi tax rule is charged, as it always was", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, purchase());
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const row = await bill(db, saved.body.purchase_id);
    assert.equal(Number(row.basic_amount), 1000);
    assert.equal(Number(row.mandi_tax_percent), 6);
    assert.equal(Number(row.mandi_tax_amount), 60);
    assert.equal(Number(row.gross_amount), 1110, "basic + tax + freight");
    assert.equal(row.mandi_tax_exempt, false, "nothing was ticked, so this zero is the rule's doing");
  });
});

test("with the tick, the bill carries no mandi tax, and only the tax leaves the gross", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, purchase({ mandi_tax_exempt: true }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const row = await bill(db, saved.body.purchase_id);
    assert.equal(Number(row.basic_amount), 1000, "the goods are priced exactly as before");
    assert.equal(Number(row.mandi_tax_percent), 0);
    assert.equal(Number(row.mandi_tax_amount), 0);
    assert.equal(Number(row.gross_amount), 1050, "basic + freight, and nothing else moved");
    assert.equal(row.mandi_tax_exempt, true, "a deliberate zero, told apart from the rules' zero");

    // The fruit's own line carries none either, so costing a sale from this lot cannot pick the
    // tax back up.
    const items = (await db.query(
      "SELECT mandi_tax_amount FROM purchase_items WHERE purchase_id = $1",
      [saved.body.purchase_id],
    )).rows;
    assert.equal(items.length, 1);
    assert.equal(Number(items[0].mandi_tax_amount), 0);
  });
});

test("the tick is stored, so an edit that sends no tick keeps the bill tax-free", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, purchase({ mandi_tax_exempt: true }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    // The evening rate entry, and any other correction: the bill's money is worked out again from a
    // screen that carries no tick at all. Before the flag was stored this put the 6% straight back
    // on a bill the supplier was never charged it on.
    const edited = await edit(context, id, {
      ...purchase(),
      product_id: 10,
      quantity: 10,
      purchase_rate: 120,
      reason: "Rate entered in the evening",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const row = await bill(db, id);
    assert.equal(Number(row.basic_amount), 1200, "the new rate was taken");
    assert.equal(Number(row.mandi_tax_amount), 0, "and the tax did not come back");
    assert.equal(Number(row.mandi_tax_percent), 0);
    assert.equal(Number(row.gross_amount), 1250, "basic + freight");
    assert.equal(row.mandi_tax_exempt, true, "the bill is still marked exempt");
  });
});

test("an edit that does send the tick off charges the tax from then on", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, purchase({ mandi_tax_exempt: true }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    const edited = await edit(context, id, {
      ...purchase(),
      product_id: 10,
      quantity: 10,
      purchase_rate: 100,
      mandi_tax_exempt: false,
      reason: "Mandi tax does apply after all",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const row = await bill(db, id);
    assert.equal(Number(row.mandi_tax_percent), 6);
    assert.equal(Number(row.mandi_tax_amount), 60);
    assert.equal(row.mandi_tax_exempt, false, "the tick is not a one-way door");
  });
});

test("which tick a repricing works with: the request's when it sent one, else the bill's", async () => {
  {
    assert.equal(
      server.inheritedMandiTaxExempt({ hasMandiTaxExempt: true, mandiTaxExempt: false }, { mandi_tax_exempt: true }),
      false,
      "a screen that has the tick and sends it off is obeyed",
    );
    assert.equal(
      server.inheritedMandiTaxExempt({ hasMandiTaxExempt: true, mandiTaxExempt: true }, { mandi_tax_exempt: false }),
      true,
    );
    assert.equal(
      server.inheritedMandiTaxExempt(undefined, { mandi_tax_exempt: true }),
      true,
      "no entry at all still keeps the bill's own flag",
    );
    assert.equal(server.inheritedMandiTaxExempt({ hasMandiTaxExempt: false }, {}), false);
    assert.equal(server.inheritedMandiTaxExempt({ hasMandiTaxExempt: false }, undefined), false);
  }
});

test("the tick only ever takes tax off a sale, and never adds tax the rules would not charge", async () => {
  // With sales mandi tax switched off in the shop's settings -- which is how it ships -- a bill
  // carries none whether the tick is on or off. The flag still records what the counter chose.
  const off = server.calculateSalesMandiTax({
    grossAmount: 1000,
    itemDiscountAmount: 0,
    invoiceDiscountAmount: 0,
    customerAccount: { id: 7, system_account: false },
    config: { enabled: false, rate: 0, basis: "NET_AFTER_ALL_DISCOUNTS", customerScope: "REGISTERED_CUSTOMERS", excludedCategories: [] },
    lines: [],
    exempt: true,
  });
  assert.equal(off.taxAmount, 0);
  assert.equal(off.taxRate, 0);
  assert.equal(off.mandiTaxExempt, true);

  const config = {
    enabled: true,
    rate: 5,
    basis: "NET_AFTER_ALL_DISCOUNTS",
    customerScope: "REGISTERED_CUSTOMERS",
    productScope: "ALL_PRODUCTS",
    effectiveDate: null,
    excludedCategories: [],
  };
  const customerAccount = { id: 7, system_account: false };
  const args = { grossAmount: 1000, itemDiscountAmount: 0, invoiceDiscountAmount: 0, customerAccount, config, lines: [] };

  const charged = server.calculateSalesMandiTax({ ...args });
  assert.equal(charged.taxAmount, 50, "the shop's 5% is charged when nothing is ticked");
  assert.equal(charged.mandiTaxExempt, false);

  const ticked = server.calculateSalesMandiTax({ ...args, exempt: true });
  assert.equal(ticked.taxAmount, 0, "the tick takes the shop's tax off this one bill");
  assert.equal(ticked.taxRate, 0);
  assert.equal(ticked.taxableAmount, 0);
  assert.equal(ticked.taxConfigSnapshot, null, "no tax was charged, so there is no tax to describe");
  assert.equal(ticked.mandiTaxExempt, true);
});

test("the sale tick is read as sent, and `undefined` when the app sent no opinion", () => {
  assert.equal(server.readSaleMandiTaxExempt({ mandi_tax_exempt: true }), true);
  assert.equal(server.readSaleMandiTaxExempt({ mandi_tax_exempt: "true" }), true);
  assert.equal(server.readSaleMandiTaxExempt({ mandi_tax_exempt: false }), false);
  // An older app, or an edit screen without the tick: no opinion, so the caller keeps the bill's.
  assert.equal(server.readSaleMandiTaxExempt({}), undefined);
  assert.equal(server.readSaleMandiTaxExempt({ mandi_tax_exempt: null }), undefined);
  assert.equal(server.readSaleMandiTaxExempt(undefined), undefined);
  // Anything else is not the tick being on. A stray string must never charge or uncharge tax.
  assert.equal(server.readSaleMandiTaxExempt({ mandi_tax_exempt: "yes" }), false);
});
