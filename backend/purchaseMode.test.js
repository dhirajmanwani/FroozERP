"use strict";

/**
 * How the maal was bought: on the mandi's credit, or with cash on the spot (the owner, 27 Dec 2026).
 *
 *   "dekh do tarike se maal liya jata he. One on credit and other on cash.
 *    Credit - kabhi kabhi bill receive tabhi ho jata he pr mostly baad me hota he. Is me do mode
 *    hote he mandi tax ya no mandi tax.
 *    Aur cash mode mtlb usi time maal kharid liya. Isme koi tax nhi."
 *
 * ## Why this is not the "Paid now / Pay later" question the screen already asked
 *
 * `purchases.purchase_type` is about the *money*: has the supplier been paid yet.
 * `purchases.purchase_mode` is about the *purchase*: was it taken on the mandi's credit or bought
 * outright. A mandi credit bill that happens to be paid the moment it arrives is still a credit
 * purchase and still carries its mandi tax -- so reading "Paid now" as "cash purchase" would quietly
 * strip the tax off such a bill, and the rebate with it (rule 6 of `purchaseRebate.js`: no mandi tax,
 * no rebate). That is real money on a real supplier's account, which is why the two are stored
 * separately and why the pair that cannot both be true is refused by name rather than corrected.
 *
 * ## What is pinned here
 *
 * Against the real schema (`initializeDatabase()`'s SQL and then every registered cloud migration,
 * applied to PGlite), through the real handlers:
 *   - a CASH-mode bill carries no mandi tax and earns no rebate **even when the body asks for the
 *     tax** -- the server decides it where the money is, not the screen that asked;
 *   - a CREDIT-mode bill is untouched: the shop's 6% is charged and the rebate rule is earned, to
 *     the paisa, so a regression shows as a number and not as a shrug;
 *   - mode CASH with `purchase_type` CREDIT is refused 400 `CASH_PURCHASE_CANNOT_BE_CREDIT`;
 *   - an edit, a completion and a join that send no `purchase_mode` keep the bill's stored mode --
 *     the path most likely to rot, because those screens reprice a bill without carrying the
 *     question;
 *   - a row with no mode, or a NULL one from before the column existed, reads as CREDIT;
 *   - the backend's rule is the contract in `frontend/src/local/purchaseMode.js`, word for word on
 *     the refusal and value for value on the tick.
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

/** One supplier, one fruit, a 6% mandi tax on local purchases, and one rebate slab: 2% within 7 days. */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO suppliers (id, supplier_name, company_id, opening_balance) VALUES (40, 'Mandi Traders', 1, 0);
  INSERT INTO products (id, product_name, unit, origin_type, company_id, active, selling_rate) VALUES
    (10, 'Apple', 'KG', 'LOCAL', 1, TRUE, 150);
  DELETE FROM mandi_tax_rules;
  INSERT INTO mandi_tax_rules (origin_type, tax_percent, active) VALUES ('LOCAL', 6, TRUE);
  DELETE FROM rebate_rules;
  INSERT INTO rebate_rules (id, rule_name, pay_within_days, rebate_percent, active)
    VALUES (1, 'Paid within 7 days', 7, 2, TRUE);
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
        device_id: "FZDEV-PURCHASE-MODE",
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

const collect = () => {
  const out = { status: 200, body: undefined };
  const res = {
    status(code) { out.status = code; return this; },
    json(value) { out.body = value; return this; },
  };
  return { out, res };
};

const save = async (context, body) => {
  const { out, res } = collect();
  operationCounter += 1;
  await server.createPurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: { idempotency_key: `purchase-mode-test-${operationCounter}`, ...body },
    params: {},
    headers: {},
    v3OperationalContext: context,
  }, res);
  return out;
};

/** Correct a saved bill, as the edit screen and the evening rate entry both do. */
const edit = async (context, id, body) => {
  const { out, res } = collect();
  operationCounter += 1;
  await server.updatePurchaseHandler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: { idempotency_key: `purchase-mode-edit-${operationCounter}`, ...body },
    params: { id: String(id) },
    headers: {},
    v3OperationalContext: context,
  }, res);
  return out;
};

/** Complete a pending arrival, as the evening rate entry does. */
const complete = async (context, id, body) => {
  const { out, res } = collect();
  operationCounter += 1;
  await server.completePurchaseBillHandler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: { idempotency_key: `purchase-mode-complete-${operationCounter}`, ...body },
    params: { id: String(id) },
    headers: {},
    v3OperationalContext: context,
  }, res);
  return out;
};

/** 10 kg Apple at 100 on the mandi's credit, with 50 of freight so the gross is not the basic. */
const purchase = (extra = {}) => ({
  branch_id: 1,
  supplier_id: 40,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_type: "CREDIT",
  purchase_date: "2026-12-27",
  freight_charges: 50,
  labour_charges: 0,
  other_charges: 0,
  paid_amount: 0,
  payment_date: null,
  purchase_charges: [],
  items: [{ product_id: 10, quantity: 10, purchase_rate: 100 }],
  ...extra,
});

/** The same goods, paid on the spot: what "Paid now" needs on top. */
const paidNow = (amount, extra = {}) => purchase({
  purchase_type: "CASH",
  payment_mode: "CASH",
  paid_amount: amount,
  payment_date: "2026-12-27",
  ...extra,
});

const bill = async (db, id) => (await db.query("SELECT * FROM purchases WHERE id = $1", [id])).rows[0];

test("a cash purchase carries no mandi tax and no rebate, even when the body asks for the tax", async () => {
  await withDatabase(async ({ db, context }) => {
    // The body says "charge the mandi tax" (the tick is off) and the mode says the maal was bought
    // with cash on the spot. The mode wins, on the server, because there is no mandi bill to tax --
    // "isme koi tax nhi". An old app, a replayed offline queue or a hand-built request cannot talk
    // the tax back on.
    const saved = await save(context, paidNow(1050, { purchase_mode: "CASH", mandi_tax_exempt: false }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const row = await bill(db, saved.body.purchase_id);
    assert.equal(row.purchase_mode, "CASH", "the mode is stored on the bill");
    assert.equal(Number(row.basic_amount), 1000, "the goods are priced exactly as on any other bill");
    assert.equal(Number(row.mandi_tax_percent), 0);
    assert.equal(Number(row.mandi_tax_amount), 0, "no mandi bill, so no mandi tax");
    assert.equal(Number(row.gross_amount), 1050, "basic + freight, and nothing else");
    assert.equal(row.mandi_tax_exempt, true, "the mode settled the tick, whatever the body sent");
    // No mandi tax, no rebate: paid in full on the day, which on a mandi bill earns the 2% slab.
    assert.equal(Number(row.rebate_amount), 0, "no tax, so nothing to take a rebate off");
    assert.equal(Number(row.rebate_percent), 0);
    assert.equal(Number(row.net_payable), 1050);
    assert.equal(Number(row.paid_amount), 1050);
    assert.equal(Number(row.balance_amount), 0);
    assert.equal(row.payment_status, "PAID");

    // The fruit's own line carries no tax either, so costing a sale from this lot cannot pick it up.
    const items = (await db.query(
      "SELECT mandi_tax_amount, rebate_amount FROM purchase_items WHERE purchase_id = $1",
      [saved.body.purchase_id],
    )).rows;
    assert.equal(items.length, 1);
    assert.equal(Number(items[0].mandi_tax_amount), 0);
    assert.equal(Number(items[0].rebate_amount), 0);

    // The saved row goes back to the app, so the edit screen can show the choice again.
    assert.equal(saved.body.purchase.purchase_mode, "CASH");
  });
});

test("a credit purchase is untouched: the shop's tax is charged and its rebate earned, to the paisa", async () => {
  await withDatabase(async ({ db, context }) => {
    // The control for the test above, and the one that would catch the mistake this feature exists
    // to avoid: a mandi bill paid the moment it arrives. Paid now, but still the mandi's bill.
    //   basic 1000 + 6% tax 60 + freight 50 = gross 1110; rebate 2% = 22.20; net 1087.80.
    const saved = await save(context, paidNow(1087.8, { purchase_mode: "CREDIT" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const row = await bill(db, saved.body.purchase_id);
    assert.equal(row.purchase_mode, "CREDIT");
    assert.equal(Number(row.basic_amount), 1000);
    assert.equal(Number(row.mandi_tax_percent), 6);
    assert.equal(Number(row.mandi_tax_amount), 60);
    assert.equal(Number(row.gross_amount), 1110);
    assert.equal(row.mandi_tax_exempt, false);
    assert.equal(Number(row.rebate_percent), 2);
    assert.equal(Number(row.rebate_amount), 22.2, "2% of 1110, which a cash purchase would not earn");
    assert.equal(Number(row.net_payable), 1087.8);
    assert.equal(Number(row.balance_amount), 0);
  });
});

test("a credit purchase may still be billed without mandi tax: the tick is the person's", async () => {
  await withDatabase(async ({ db, context }) => {
    // "Is me do mode hote he mandi tax ya no mandi tax": the mode does not take the tick away from a
    // credit bill, it only settles it on a cash one.
    const saved = await save(context, purchase({ purchase_mode: "CREDIT", mandi_tax_exempt: true }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));

    const row = await bill(db, saved.body.purchase_id);
    assert.equal(row.purchase_mode, "CREDIT");
    assert.equal(Number(row.mandi_tax_amount), 0);
    assert.equal(row.mandi_tax_exempt, true);
    assert.equal(Number(row.gross_amount), 1050);
  });
});

test("a cash purchase cannot be left to pay later: the pair is refused, not corrected", async () => {
  await withDatabase(async ({ db, context }) => {
    const refused = await save(context, purchase({ purchase_mode: "CASH", purchase_type: "CREDIT" }));
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "CASH_PURCHASE_CANNOT_BE_CREDIT");
    assert.match(refused.body.message, /bought and paid on the spot/);
    // Nothing was written: a refusal leaves the day exactly as it was.
    assert.equal((await db.query("SELECT COUNT(*)::INT AS n FROM purchases")).rows[0].n, 0);
  });
});

test("an edit that sends no mode keeps the bill's: a cash purchase stays tax-free", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, paidNow(1050, { purchase_mode: "CASH" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    // The screen that reprices the bill carries no mode at all -- an older app, or a correction that
    // only touched the rate. Without the stored mode this put the mandi's 6%, and a rebate, onto a
    // purchase that was paid in cash at the mandi gate.
    const edited = await edit(context, id, {
      ...paidNow(1200),
      product_id: 10,
      quantity: 10,
      purchase_rate: 115,
      reason: "Rate corrected from the slip",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const row = await bill(db, id);
    assert.equal(row.purchase_mode, "CASH", "the stored mode was kept, not guessed at");
    assert.equal(Number(row.basic_amount), 1150, "the new rate was taken");
    assert.equal(Number(row.mandi_tax_amount), 0, "and the tax did not come back");
    assert.equal(row.mandi_tax_exempt, true);
    assert.equal(Number(row.gross_amount), 1200, "basic + freight");
    assert.equal(Number(row.rebate_amount), 0, "nor did the rebate");
  });
});

test("an edit that does send a mode is obeyed: a bill entered as cash by mistake can be corrected", async () => {
  await withDatabase(async ({ db, context }) => {
    const saved = await save(context, paidNow(1050, { purchase_mode: "CASH" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    const edited = await edit(context, id, {
      ...purchase(),
      purchase_mode: "CREDIT",
      product_id: 10,
      quantity: 10,
      purchase_rate: 100,
      reason: "It was the mandi's bill after all",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const row = await bill(db, id);
    assert.equal(row.purchase_mode, "CREDIT", "the mode is not a one-way door");
    assert.equal(Number(row.mandi_tax_amount), 60, "and the mandi's tax is charged again");
    assert.equal(row.mandi_tax_exempt, false);
    assert.equal(Number(row.gross_amount), 1110, "basic + tax + freight");
    // Left to pay later now, so this bill earns its rebate when Accounts clears it, not here.
    assert.equal(Number(row.rebate_amount), 0);
    assert.equal(Number(row.net_payable), 1110);
  });
});

test("completing an arrival without a mode keeps the arrival's, and the mandi's tax with it", async () => {
  await withDatabase(async ({ db, context }) => {
    // An arrival is the mandi's goods with no bill yet, so it is a credit purchase; the completion
    // screen never asks the question. The stored CREDIT must survive the repricing.
    const arrival = await save(context, purchase({
      purchase_bill_status: "BILL_PENDING",
      items: [{ product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 140 }],
    }));
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const id = arrival.body.purchase_id;
    assert.equal((await bill(db, id)).purchase_mode, "CREDIT", "an arrival is the mandi's");

    // The one-fruit completion form: the evening rate entry, with no `items` array and no mode.
    const { items, ...oneFruit } = purchase();
    assert.equal(items.length, 1, "the completion form below is this one fruit, sent flat");
    const completed = await complete(context, id, {
      ...oneFruit,
      product_id: 10,
      quantity: 10,
      purchase_rate: 100,
      reason: "Bill received in the evening",
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    const row = await bill(db, id);
    assert.equal(row.purchase_mode, "CREDIT");
    assert.equal(Number(row.mandi_tax_amount), 60, "a completed mandi bill carries the shop's tax");
    assert.equal(Number(row.gross_amount), 1110);
  });
});

test("an entry joined to the day's bill keeps that bill's mode", async () => {
  await withDatabase(async ({ db, context }) => {
    // One bill per supplier per day: the second entry is added to the first bill, which is repriced
    // whole. Nothing on that path asks how the maal was bought, so the bill's own mode must hold.
    const first = await save(context, purchase({ purchase_mode: "CREDIT" }));
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const id = first.body.purchase_id;

    const second = await save(context, purchase({
      freight_charges: 0,
      items: [{ product_id: 10, quantity: 5, purchase_rate: 200 }],
    }));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.purchase_id, id, "the second entry joined the day's bill");

    const row = await bill(db, id);
    assert.equal(row.purchase_mode, "CREDIT", "the joined bill still says how the maal was bought");
    assert.equal(Number(row.basic_amount), 2000, "1000 + 1000");
    assert.equal(Number(row.mandi_tax_amount), 120, "6% of the whole bill");
    assert.equal(Number(row.gross_amount), 2170, "basic + tax + the freight of the first entry");
  });
});

test("a row with no mode of its own, and a NULL one, read as CREDIT", async () => {
  await withDatabase(async ({ db, context }) => {
    // Every bill saved before 27 Dec 2026 is a mandi purchase, so the column's default is the whole
    // backfill. A row written by a path that does not name the column still reads CREDIT.
    const row = (await db.query(
      `INSERT INTO purchases (supplier_id, supplier_name, branch_id, total_amount, purchase_date)
       VALUES (40, 'Mandi Traders', 1, 0, '2026-12-01') RETURNING purchase_mode`
    )).rows[0];
    assert.equal(row.purchase_mode, "CREDIT", "the column's default is the backfill");

    // And a genuine absence -- a NULL read back from an older row, or a row the column has not
    // reached -- is read as CREDIT rather than as a mode nobody chose.
    assert.equal(server.readPurchaseMode(null), "CREDIT");
    assert.equal(server.readPurchaseMode(undefined), "CREDIT");
    assert.equal(server.readPurchaseMode(""), "CREDIT");
    assert.equal(server.readPurchaseMode("   "), "CREDIT");
    assert.equal(server.readPurchaseMode("PENDING_BILL"), "CREDIT", "a word from the other column is not a mode");
    assert.equal(server.readPurchaseMode("cash"), "CASH", "case and spacing are not the answer");
    assert.equal(server.readPurchaseMode(" Cash "), "CASH");
    assert.equal(
      server.inheritedPurchaseMode({ hasPurchaseMode: false }, { purchase_mode: null }),
      "CREDIT",
      "an old row repriced by a screen with no mode stays a mandi purchase",
    );
    assert.ok(context, "the database rig ran");
  });
});

test("which mode a repricing works with: the request's when it sent one, else the bill's", () => {
  assert.equal(
    server.inheritedPurchaseMode({ hasPurchaseMode: true, purchaseMode: "CREDIT" }, { purchase_mode: "CASH" }),
    "CREDIT",
    "a screen that has the question and answers it is obeyed",
  );
  assert.equal(
    server.inheritedPurchaseMode({ hasPurchaseMode: true, purchaseMode: "CASH" }, { purchase_mode: "CREDIT" }),
    "CASH",
  );
  assert.equal(
    server.inheritedPurchaseMode({ hasPurchaseMode: false }, { purchase_mode: "CASH" }),
    "CASH",
    "a screen with no opinion keeps the bill's own mode",
  );
  assert.equal(
    server.inheritedPurchaseMode(undefined, { purchase_mode: "CASH" }),
    "CASH",
    "no entry at all still keeps the bill's own mode",
  );
  assert.equal(server.inheritedPurchaseMode({ hasPurchaseMode: false }, undefined), "CREDIT");
});

test("the tick a cash purchase was stored with is dropped when its mode is corrected", () => {
  // A cash purchase is stored exempt because its mode says so, not because anybody ticked anything:
  // there is no tick on that screen to make. Correcting such a bill to the mandi's credit must not
  // carry that derived TRUE along, or a mandi bill ends up with no tax and no rebate -- money off a
  // supplier's account that nobody asked for. A tick the request does send still wins.
  const cashBill = { purchase_mode: "CASH", mandi_tax_exempt: true };
  assert.equal(server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: false }, cashBill, "CREDIT"), false);
  assert.equal(server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: false }, cashBill, "CASH"), true,
    "still a cash purchase, so still exempt");
  assert.equal(server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: true, mandiTaxExempt: true }, cashBill, "CREDIT"), true,
    "a tick the request sent is the person's own answer and is obeyed");

  // A credit bill's tick is the person's answer, so it is inherited exactly as it always was.
  const ticked = { purchase_mode: "CREDIT", mandi_tax_exempt: true };
  assert.equal(server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: false }, ticked, "CREDIT"), true);
  assert.equal(server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: true, mandiTaxExempt: false }, ticked, "CREDIT"), false);
  // And an old row with no mode at all reads as CREDIT, so nothing about it changes.
  assert.equal(
    server.inheritedMandiTaxExemptForMode({ hasMandiTaxExempt: false }, { mandi_tax_exempt: true }, "CREDIT"),
    true,
  );
});

test("the backend's rule is the contract the desktop was written against", () => {
  // `frontend/src/local/purchaseMode.js` is the one statement of this rule; the backend restates it
  // because it is CommonJS and the contract is ESM. Restated means it can drift, so the two are
  // compared here rather than trusted: a refusal the app explains one way and the server another is
  // a bill the person cannot save and cannot understand.
  const contract = fs.readFileSync(
    path.join(__dirname, "..", "frontend", "src", "local", "purchaseMode.js"),
    "utf8",
  );
  const message = contract.match(/code: "CASH_PURCHASE_CANNOT_BE_CREDIT",\s*\n\s*message: "((?:[^"\\]|\\.)*)"/);
  assert.ok(message, "the contract no longer states the refusal where this test reads it");
  const refusal = server.purchaseModeRefusal({ purchaseMode: "CASH", purchaseType: "CREDIT" });
  assert.equal(refusal.code, "CASH_PURCHASE_CANNOT_BE_CREDIT");
  assert.equal(refusal.message, JSON.parse(`"${message[1]}"`), "the two sides word the refusal differently");

  // The second refusal, worded the same way on both sides: a cash purchase has no later bill.
  const laterBill = contract.match(/code: "CASH_PURCHASE_HAS_NO_LATER_BILL",\s*\n\s*message: "((?:[^"\\]|\\.)*)"/);
  assert.ok(laterBill, "the contract no longer states the later-bill refusal where this test reads it");
  const pending = server.purchaseModeRefusal({ purchaseMode: "CASH", purchaseBillStatus: "BILL_PENDING" });
  assert.equal(pending.code, "CASH_PURCHASE_HAS_NO_LATER_BILL");
  assert.equal(pending.message, JSON.parse(`"${laterBill[1]}"`), "the two sides word the refusal differently");
  assert.equal(server.purchaseModeRefusal({ purchaseMode: "CASH", purchaseBillStatus: "BILL_COMPLETED" }), null);
  assert.equal(server.purchaseModeRefusal({ purchaseMode: "CREDIT", purchaseBillStatus: "BILL_PENDING" }), null);

  // Those two pairs are the only things refused: everything else about a cash purchase is allowed.
  assert.equal(server.purchaseModeRefusal({ purchaseMode: "CASH", purchaseType: "CASH" }), null);
  assert.equal(server.purchaseModeRefusal({ purchaseMode: "CREDIT", purchaseType: "CREDIT" }), null);
  assert.equal(server.purchaseModeRefusal({ purchaseMode: "CREDIT", purchaseType: "CASH" }), null);
  assert.equal(server.purchaseModeRefusal({}), null);

  // And the tick each mode forces, which both sides compute for themselves.
  assert.equal(server.mandiTaxExemptForMode("CASH", false), true, "a cash purchase is exempt whatever was ticked");
  assert.equal(server.mandiTaxExemptForMode("CASH", true), true);
  assert.equal(server.mandiTaxExemptForMode("CREDIT", false), false, "a credit purchase keeps the person's answer");
  assert.equal(server.mandiTaxExemptForMode("CREDIT", true), true);
  assert.equal(server.mandiTaxExemptForMode(null, false), false, "an unknown mode is CREDIT, which changes nothing");
});

test("a bill charging no mandi tax saves even where the shop has set no mandi tax rate", async () => {
  await withDatabase(async ({ db, context }) => {
    // 27 Dec 2026. The rule lookup happened before the exemption, so a shop with no active rule for
    // an origin was refused even on a bill that would have charged ₹0 either way -- a cash purchase,
    // or a credit one with "No mandi tax on this one" ticked. A refusal with no money behind it:
    // the rate it could not find would have been multiplied by nothing. It is asked now only of a
    // bill that could actually carry the tax.
    await db.query("DELETE FROM mandi_tax_rules");

    const cash = await save(context, paidNow(1050, { purchase_mode: "CASH" }));
    assert.equal(cash.status, 201, JSON.stringify(cash.body));
    assert.equal(Number((await bill(db, cash.body.purchase_id)).mandi_tax_amount), 0);

    const ticked = await save(context, paidNow(1050, { mandi_tax_exempt: true }));
    assert.equal(ticked.status, 201, JSON.stringify(ticked.body));
    assert.equal(Number((await bill(db, ticked.body.purchase_id)).mandi_tax_amount), 0);

    // A bill that really would carry the tax is still refused, and still says where to set it up.
    const taxed = await save(context, paidNow(1050));
    assert.equal(taxed.status, 400, JSON.stringify(taxed.body));
    assert.match(taxed.body.message, /Settings, Mandi Tax/);
    assert.match(taxed.body.message, /local fruit/, "the origin in shop words, not the raw enum");
  });
});

/** Correct a cash purchase to the mandi's credit (`PUT /api/v3/purchases/:id/purchase-mode`). */
const changeMode = async (context, id, body) => {
  const { out, res } = collect();
  operationCounter += 1;
  await server.changePurchaseModeHandler({
    auth: { userId: 1, branchId: 1, companyId: 1, role: "Owner" },
    body: {
      idempotency_key: `purchase-mode-switch-${operationCounter}`,
      reason: "Entered as cash by mistake",
      purchase_mode: "CREDIT",
      ...body,
    },
    params: { id: String(id) },
    headers: {},
    v3OperationalContext: context,
  }, res);
  return out;
};

test("a cash purchase corrected to credit lands on the mode the contract calls CREDIT", async () => {
  await withDatabase(async ({ db, context }) => {
    // The correction route is the fourth writer that has to honour the stored mode, and the only one
    // that changes it on purpose. The value it writes is the contract's own, not a word of its own:
    // the desktop reads `purchase_mode` back through `readPurchaseMode` in
    // `frontend/src/local/purchaseMode.js`, so a bill corrected to anything that file does not know
    // would read as CREDIT on the screen and as something else in every report.
    const saved = await save(context, paidNow(1050, { purchase_mode: "CASH" }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.purchase_id;

    const fixed = await changeMode(context, id, { mandi_tax_exempt: false });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));

    const row = await bill(db, id);
    assert.equal(row.purchase_mode, "CREDIT");
    assert.equal(server.readPurchaseMode(row.purchase_mode), "CREDIT", "and reads as CREDIT on both sides");
    assert.equal(row.mandi_tax_exempt, false, "the tick the mode derived went with the mode");
    assert.equal(Number(row.mandi_tax_amount), 60, "so the shop's 6% is charged again");
    assert.equal(Number(row.paid_amount), 0, "and the cash that went out has come back");
    assert.equal(row.payment_mode, null);
    assert.equal(Number(row.balance_amount), 1110, "the mandi firm is owed the net");
  });
});

test("the correction names the mode with the words the screen shows, and only corrects one way", async () => {
  // The same restatement as the refusals above: the contract is the one statement of these words, so
  // the route's sentences are compared with it rather than trusted. A refusal that names a control
  // the screen does not have is a refusal the owner cannot act on.
  const contract = fs.readFileSync(
    path.join(__dirname, "..", "frontend", "src", "local", "purchaseMode.js"),
    "utf8",
  );
  const credit = contract.match(/value: "CREDIT",\s*\n\s*title: "((?:[^"\\]|\\.)*)"/);
  assert.ok(credit, "the contract no longer titles the credit mode where this test reads it");
  const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const start = source.indexOf("const changePurchaseModeHandler = async");
  assert.ok(start > 0, "the correction handler is gone");
  const handler = source.slice(start, source.indexOf("\n};\n", start));
  const title = JSON.parse(`"${credit[1]}"`);
  for (const code of ["PURCHASE_MODE_SWITCH_UNSUPPORTED", "PURCHASE_MODE_ALREADY_CREDIT"]) {
    const refusal = handler.slice(handler.indexOf(`code: "${code}"`));
    assert.ok(
      refusal.slice(0, 400).includes(title.replace(/"/g, "\\\"")),
      `${code} must name the mode as the screen labels it ("${title}")`,
    );
  }
  // CREDIT is the only target: the contract's other mode is not a correction this route makes.
  assert.match(handler, /!== "CREDIT"/);
  assert.doesNotMatch(handler, /=== "CASH"\s*\)\s*\{\s*\n\s*\/\/ correct/, "no CASH branch was added");
});
