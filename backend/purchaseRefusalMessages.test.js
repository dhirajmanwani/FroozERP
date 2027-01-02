"use strict";

/**
 * Every refusal a purchase save gives has to tell the owner what to do (27 Dec 2026).
 *
 * ## What happened
 *
 * A bill the screen showed as ₹400.06 was refused with "Paid amount cannot exceed net payable
 * amount" -- a sentence that named no box, gave no figure, and did not say what to change. The
 * owner: "Jab 400.06 he toh 400.06 he. Toh ye message kyu aa rha he." Two things were wrong:
 *
 *   - the server adds up per-line rounded amounts while the screen totals unrounded ones, so a
 *     bare `paid > net` refused a bill over a fraction of a paisa of drift;
 *   - and when it did refuse, the sentence was unusable.
 *
 * ## What is pinned here, against the real schema (`initializeDatabase()`'s own SQL and then every
 * registered cloud migration, applied to PGlite)
 *
 *   - paying more than the bill by a real amount is still refused, with both figures, the box named
 *     as the screen labels it ("Amount paid"), and the code `PAID_MORE_THAN_BILL`;
 *   - paying within half a paisa of the bill is accepted and the bill is saved as fully paid -- the
 *     same `MONEY_TOLERANCE` the rebate maths uses, not a second constant;
 *   - a line with no rate names the fruit, both when the bill is first saved and when a pending
 *     arrival's bill is completed;
 *   - the refusals that used to print internal words say the screen's own words instead, and the
 *     one about a shop -- for which there is no box on the screen -- says what it really means;
 *   - each catch-all answers "did it save or not?", and may only promise "nothing changed" because
 *     its handler rolls the transaction back and tracks whether it had committed.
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

// The app must be loaded through the sandbox before `server.js` is required.
loadServerApp();
const server = require("./server");
const purchaseRebate = require("./purchaseRebate");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const OWNER_ID = 1; // the bootstrap's seeded Owner
const AUTH = { userId: OWNER_ID, branchId: 1, companyId: 1 };

/** The SQL `initializeDatabase()` runs, as written, then every registered cloud migration. */
const bootstrapStatements = () => {
  const opener = "await pool.query(`";
  const start = SOURCE.indexOf(opener, SOURCE.indexOf("const initializeDatabase = async")) + opener.length;
  const end = SOURCE.indexOf("`);", start);
  const sql = SOURCE.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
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
  operationCounter += 1;
  const keyed = { idempotency_key: `purchase-refusal-test-${operationCounter}`, ...body };
  await handler({ auth: AUTH, body: keyed, params, headers: {}, v3OperationalContext: undefined }, res);
  return { status: statusCode, body: payload };
};

const one = async (db, sql, values = []) => (await db.query(sql, values)).rows[0];
const money = (value) => Number(value);

/**
 * A bill bought with cash on the spot, so there is no mandi tax and no rebate and the bill is its
 * own gross: 10.001 kg of Apple at ₹40 is ₹400.04 to the paisa, and ₹400.044 unrounded -- the kind
 * of fraction the screen's own total carries.
 */
const cashBill = (extra = {}) => ({
  supplier_id: 40,
  branch_id: 1,
  purchase_bill_status: "BILL_COMPLETED",
  purchase_mode: "CASH",
  purchase_type: "CASH",
  payment_mode: "CASH",
  purchase_date: "2026-12-20",
  payment_date: "2026-12-20",
  bill_number: "MT-1",
  freight_charges: 0,
  labour_charges: 0,
  other_charges: 0,
  purchase_charges: [],
  paid_amount: 400.04,
  items: [{ product_id: 10, quantity: 10.001, purchase_rate: 40, unit: "KG", origin_type: "LOCAL" }],
  ...extra,
});

test("paying more than the bill is refused with both figures, the box, and a code the app can act on", async () => {
  await withDatabase(async ({ db }) => {
    const over = await callHandler(server.createPurchaseBillHandler, { body: cashBill({ paid_amount: 410 }) });
    assert.equal(over.status, 400, JSON.stringify(over.body));
    assert.equal(over.body.code, "PAID_MORE_THAN_BILL");
    assert.equal(
      over.body.message,
      "Amount paid is \u20b9410.00 but this bill comes to \u20b9400.04. Change \"Amount paid\" to \u20b9400.04 or less.",
    );
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0, "and nothing is saved");
  });
});

test("paying within half a paisa of the bill is accepted, and the bill is saved as fully paid", async () => {
  await withDatabase(async ({ db }) => {
    // The screen's unrounded total: 10.001 x 40 = 400.044, while the server's own total is the
    // per-line rounded 400.04. Four thousandths of a rupee must not refuse a bill.
    assert.equal(purchaseRebate.MONEY_TOLERANCE, 0.005, "one tolerance for the whole module");
    const saved = await callHandler(server.createPurchaseBillHandler, { body: cashBill({ paid_amount: 400.044 }) });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const bill = await one(db, "SELECT * FROM purchases WHERE id = $1", [saved.body.purchase_id]);
    assert.equal(money(bill.net_payable), 400.04);
    assert.equal(money(bill.balance_amount), 0, "settled, never half a paisa owed back to the shop");
    assert.equal(bill.payment_status, "PAID");
  });
});

test("a fruit with no rate is named, when the bill is saved and when a pending bill is completed", async () => {
  await withDatabase(async ({ db }) => {
    // Two fruits on one bill, the second with no rate typed: the refusal says which.
    const missing = await callHandler(server.createPurchaseBillHandler, {
      body: cashBill({
        items: [
          { product_id: 10, quantity: 10, purchase_rate: 40, unit: "KG", origin_type: "LOCAL" },
          { product_id: 11, quantity: 5, unit: "KG", origin_type: "LOCAL" },
        ],
      }),
    });
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.equal(
      missing.body.message,
      "Mango has no purchase rate on this bill. Open its line and type the rate from the supplier's bill.",
    );
    assert.equal(Number((await one(db, "SELECT COUNT(*) AS n FROM purchases")).n), 0);

    // The same on the screen where the rates are actually typed: completing an arrival's bill.
    const arrival = await callHandler(server.createPurchaseBillHandler, {
      body: {
        supplier_id: 40, branch_id: 1, purchase_bill_status: "BILL_PENDING", purchase_date: "2026-12-20",
        purchase_charges: [],
        items: [
          { product_id: 10, quantity: 10, expected_purchase_rate: 90, temporary_sale_rate: 120 },
          { product_id: 11, quantity: 5, expected_purchase_rate: 60, temporary_sale_rate: 80 },
        ],
      },
    });
    assert.equal(arrival.status, 201, JSON.stringify(arrival.body));
    const items = (await db.query(
      "SELECT pi.id, p.product_name FROM purchase_items pi JOIN products p ON p.id = pi.product_id WHERE pi.purchase_id = $1 ORDER BY pi.id",
      [arrival.body.purchase_id],
    )).rows;
    assert.deepEqual(items.map((item) => item.product_name), ["Apple", "Mango"]);
    const completed = await callHandler(server.completePurchaseBillHandler, {
      params: { id: String(arrival.body.purchase_id) },
      body: {
        supplier_id: 40, branch_id: 1, purchase_type: "CREDIT", purchase_date: "2026-12-20",
        freight_charges: 0, labour_charges: 0, other_charges: 0, purchase_charges: [], paid_amount: 0,
        reason: "Bill received",
        items: [
          { purchase_item_id: items[0].id, purchase_rate: 100 },
          { purchase_item_id: items[1].id },
        ],
      },
    });
    assert.equal(completed.status, 400, JSON.stringify(completed.body));
    assert.equal(
      completed.body.message,
      "Mango has no purchase rate on this bill. Open its line and type the rate from the supplier's bill.",
    );
    const still = await one(db, "SELECT purchase_bill_status FROM purchases WHERE id = $1", [arrival.body.purchase_id]);
    assert.equal(still.purchase_bill_status, "BILL_PENDING", "nothing was completed");
  });
});

test("the refusals say the screen's own words, and the one about the shop says what it really means", async () => {
  await withDatabase(async () => {
    const refusal = async (body) => (await callHandler(server.createPurchaseBillHandler, { body })).body.message;

    assert.equal(
      await refusal(cashBill({ supplier_id: null, supplier_name: null })),
      "Choose the supplier this maal came from in \"Supplier\" at the top, before saving.",
    );
    // "Bill status" is the code's word for the cards labelled "What are you entering?".
    assert.equal(
      await refusal(cashBill({ purchase_bill_status: "SOMETHING_ELSE" })),
      "Choose what you are entering: \"Bill received\" or \"Goods arrived, bill later\".",
    );
    // The screen asks "Pay later" or "Paid now", never "Cash or Credit".
    assert.equal(
      await refusal(cashBill({ purchase_type: "MAYBE" })),
      "Choose how this bill is paid: \"Pay later\" if the supplier is paid afterwards, or \"Paid now\".",
    );
    // Two boxes were named at once; now the empty one is named on its own.
    assert.equal(
      await refusal(cashBill({ payment_mode: "" })),
      "Choose how the supplier was paid in \"Mode\": cash, UPI, bank transfer or cheque.",
    );
    assert.equal(
      await refusal(cashBill({ paid_amount: 0 })),
      "Enter what you paid in \"Amount paid\". If nothing has been paid yet, choose \"Pay later\" instead.",
    );
    assert.equal(
      await refusal(cashBill({ items: [] })),
      "Add at least one fruit to this bill: fill in the line above and press \"Add item\".",
    );
    // There is no branch box on Purchase Entry: the shop comes from the sign-in, so this refusal
    // names neither a box nor an action he can take -- it says who can put it right.
    assert.equal(
      await refusal(cashBill({ branch_id: null })),
      "This sign-in is not attached to a shop, so a purchase cannot be saved under it. "
      + "Ask the Owner to set your shop for this user in Settings, and then sign in again.",
    );
  });
});

test("no mandi tax rate for this fruit's origin names the fruit's origin and the Settings screen", async () => {
  await withDatabase(async ({ db }) => {
    await db.query("UPDATE mandi_tax_rules SET active = FALSE");
    // A credit purchase: the mandi's bill, where the tax rule is the one that prices it.
    const refused = await callHandler(server.createPurchaseBillHandler, {
      body: cashBill({ purchase_mode: "CREDIT", purchase_type: "CREDIT", paid_amount: 0, payment_mode: null }),
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(
      refused.body.message,
      "This shop has no mandi tax rate set for local fruit, so the bill cannot be priced. Add it in Settings, Mandi Tax.",
      "never the stored LOCAL",
    );
  });
});

test("every purchase catch-all answers \"did it save or not?\", and only promises what it can prove", () => {
  const between = (start, end) => SOURCE.slice(SOURCE.indexOf(start), SOURCE.indexOf(end, SOURCE.indexOf(start)));
  const handlers = [
    ["const createPurchaseBillHandler = async", "save"],
    ["const updatePurchaseHandler = async", "update"],
    ["const completePurchaseBillHandler = async", "complete"],
    ["const editPurchaseBillLinesHandler = async", "update"],
    ["const changePurchaseModeHandler = async", "update"],
    ["const cancelPurchaseItemHandler = async", "cancel-item"],
    ["const cancelPurchaseHandler = async", "cancel"],
  ];
  for (const [opener, action] of handlers) {
    const body = between(opener, "\n};\n");
    assert.match(body, new RegExp(`purchaseWriteFailureMessage\\("${action}", committed\\)`), opener);
    // "Nothing has changed" is only true because the catch rolls back, and the flag is the one thing
    // that tells a rolled-back failure from a failure after the commit.
    assert.match(body, /let committed = false;/, opener);
    const commits = body.match(/await client\.query\("COMMIT"\);\n( *)committed = true;/g) || [];
    assert.equal(
      commits.length,
      (body.match(/await client\.query\("COMMIT"\);/g) || []).length,
      `${opener}: every COMMIT must set the flag, or a saved bill is reported as unsaved`,
    );
    assert.ok(body.indexOf('await client.query("BEGIN")') > 0, `${opener}: writes inside one transaction`);
    assert.match(body.slice(body.indexOf("} catch (error) {")), /await client\.query\("ROLLBACK"\);/, opener);
  }

  // The sentences themselves: each says whether the work was saved, in the words of what was being
  // done, and never a code word.
  for (const action of ["save", "complete", "update", "cancel", "cancel-item"]) {
    const rolledBack = server.purchaseWriteFailureMessage(action, false);
    const afterCommit = server.purchaseWriteFailureMessage(action, true);
    assert.match(rolledBack, /not (saved|completed|changed|cancelled)|not taken off/, action);
    assert.match(rolledBack, /Nothing (in the shop )?has changed/, action);
    assert.match(afterCommit, /could not be told/, action);
    for (const sentence of [rolledBack, afterCommit]) {
      assert.doesNotMatch(sentence, /Error|BILL_|_BILL|null|undefined/, action);
    }
  }
});
