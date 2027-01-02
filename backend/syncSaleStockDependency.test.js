"use strict";

/**
 * The push-order failure of 8 Dec 2026, and the stored refusal that made it permanent.
 *
 * The shop was offline. The owner entered a purchase (which created new lots) and billed from those
 * brand-new lots in the same stretch. Both sat in the outbox. The device then pushed all regular
 * operations before the purchase replays, so 13 POS sales reached the cloud ahead of the purchase
 * that created their stock. `normalizeSyncSaleItems` could not resolve `offline-lot-...` to any
 * `inventory_batches` row, the handler answered VALIDATION_ERROR ("POS sale items require product,
 * lot and quantity"), `isRetryableSyncRejection` did not cover it, so the refusal was STORED. The
 * purchase landed minutes later and the lots appeared -- but every retry re-sent the same
 * operation_id, was answered from the stored row without being judged again, and 13 real bills
 * stayed out of the cloud's books until they were put back by hand.
 *
 * So the two halves are proved here together, because either alone leaves the shop where it was:
 *   - "the stock is not here yet" is answered DEPENDENCY_MISSING and NOT stored, while a genuinely
 *     malformed line still gets a stored VALIDATION_ERROR;
 *   - a stored refusal on a NEW bill is judged again on the next push, an edit or a cancel keeps
 *     its stored answer, and an accepted bill is never touched.
 *
 * `sync_processed_operations` is a real Postgres table (PGlite) rather than a scripted response:
 * what is at stake is which row survives an `ON CONFLICT ... DO UPDATE ... WHERE`, and only a
 * database can answer that. The rest of the sale path is scripted.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadServerApp } = require("./routeAuthCoverage");

loadServerApp();
const { processSyncOperation } = require("./server");

const LOT_ID = 501;
const PRODUCT_ID = 10;
const OFFLINE_LOT_REF = "offline-lot-op-purchase-8dec-0001-0";

const PROCESSED_SCHEMA = `
  CREATE TABLE sync_processed_operations (
    operation_id VARCHAR(180) PRIMARY KEY,
    device_id VARCHAR(160) NOT NULL,
    company_id INTEGER,
    branch_id INTEGER,
    operational_location_id INTEGER,
    assignment_generation INTEGER,
    created_by_user_id INTEGER,
    source_device_id VARCHAR(160),
    entity_type VARCHAR(80) NOT NULL,
    entity_id VARCHAR(180) NOT NULL,
    result_status VARCHAR(40) NOT NULL,
    result_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`;

const context = {
  user: { id: 7, full_name: "Counter Staff" },
  companyId: 1,
  branchId: 1,
  operationalLocationId: null,
  assignmentGeneration: null,
  deviceId: "FZDEV-COUNTER1",
};

const offlineBill = ({ operationId = "op-8dec-0001", items, ...overrides } = {}) => ({
  operation_id: operationId,
  entity_type: "pos_sale",
  entity_id: "offline-invoice-8dec-1",
  operation_type: "UPSERT",
  version: 1,
  payload: {
    invoice_global_id: "offline-invoice-8dec-1",
    offline_invoice_ref: "COUNTER1-0001",
    bill_date: "2026-12-08",
    customer: { account_id: 5 },
    payments: [{ mode: "CASH", amount: 200 }],
    other_charges: [],
    items: items || [{
      // The lot the queued purchase created, named the only way the device can name it.
      product_id: `product-${PRODUCT_ID}`,
      inventory_batch_id: OFFLINE_LOT_REF,
      quantity: 2,
      selling_rate: 100,
      discount_amount: 0,
    }],
  },
  ...overrides,
});

const rows = (list) => ({ rows: list, rowCount: list.length });

/**
 * The sale path, scripted; `sync_processed_operations` answered by the database.
 *
 * `lotOnCloud` is the one thing the 8 Dec failure turns on: whether the purchase that created the
 * lot has reached the cloud yet, i.e. whether `offline-lot-...` resolves to a row.
 */
const withSyncRig = async ({ lotOnCloud = false, seed = [] } = {}, run) => {
  // Flippable: the 8 Dec sequence is two pushes of one operation with the purchase landing between
  // them, and that has to be one rig to mean anything.
  const cloud = { lotOnCloud };
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(PROCESSED_SCHEMA);
  for (const row of seed) {
    await db.query(
      `INSERT INTO sync_processed_operations (
         operation_id, device_id, company_id, branch_id, entity_type, entity_id, result_status, result_payload, processed_at
       ) VALUES ($1, $2, 1, 1, 'pos_sale', $3, $4, $5::jsonb, '2026-12-08T11:05:00Z')`,
      [row.operation_id, context.deviceId, "offline-invoice-8dec-1", row.result_status, JSON.stringify(row.result_payload)]
    );
  }

  const statements = [];
  const routes = [
    [/^SELECT id FROM inventory_batches WHERE global_id = \$1 LIMIT 1$/i, () => rows(cloud.lotOnCloud ? [{ id: LOT_ID }] : [])],
    [/^SELECT id FROM products WHERE global_id = \$1 LIMIT 1$/i, () => rows([])],
    [/SELECT product_id FROM inventory_batches WHERE id = \$1 LIMIT 1/i, () => rows([{ product_id: PRODUCT_ID }])],
    // The handler's own lot pre-check, and `buildSalePayload`'s allocation read.
    [/SELECT id, product_id, remaining_qty, batch_status FROM inventory_batches/i,
      () => rows([{ id: LOT_ID, product_id: PRODUCT_ID, remaining_qty: "40.000", batch_status: "ACTIVE" }])],
    [/FROM inventory_batches WHERE product_id = \$1/i, () => rows([{
      id: LOT_ID, remaining_qty: "40.000", purchase_rate: "60.00", purchase_bill_status: "BILL_COMPLETED",
      temporary_sale_rate: "0", lot_name: "LOT-NEW", lot_size: "10",
    }])],
    [/FROM customers WHERE id = \$1/i, () => rows([{ id: 5, customer_name: "Ravi", mobile_number: "9000000001", active: true }])],
    [/FROM products WHERE id = ANY/i, () => rows([{ id: PRODUCT_ID, product_name: "Apple", selling_rate: "100.00", unit: "KG" }])],
    [/^INSERT INTO sales /i, () => rows([{ id: 900, sale_date: "2026-12-08", entity_version: 1 }])],
    [/^INSERT INTO sale_items /i, () => rows([{ id: 9000 }])],
    [/^INSERT INTO sync_pos_sale_staging/i, () => rows([{ id: 1, entity_version: 1, updated_at: "2026-12-08T11:30:00Z" }])],
    [/^INSERT INTO sync_change_log/i, () => rows([{ change_id: "1", created_at: "2026-12-08T11:30:00Z" }])],
  ];

  const client = {
    release: () => {},
    query: async (text, values) => {
      const sql = String(typeof text === "object" && text ? text.text : text || "").replace(/\s+/g, " ").trim();
      statements.push({ sql, values: values || [] });
      if (/sync_processed_operations/i.test(sql)) {
        const result = await db.query(sql, values || []);
        return { ...result, rowCount: result.affectedRows ?? result.rows.length };
      }
      for (const [pattern, respond] of routes) {
        if (pattern.test(sql)) return respond(sql, values);
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const stored = async () => (await db.query("SELECT * FROM sync_processed_operations ORDER BY operation_id")).rows;
  try {
    return await run({ client, statements, stored, cloud });
  } finally {
    await db.close();
  }
};

const push = (client, operation) => processSyncOperation(client, operation, context);

// ---------------------------------------------------------------------------------------------
// 1. The stock has not arrived yet: answered, and not written down
// ---------------------------------------------------------------------------------------------

test("a new bill whose lot the cloud cannot resolve yet is held as DEPENDENCY_MISSING, not stored", async () => {
  await withSyncRig({ lotOnCloud: false }, async ({ client, statements, stored }) => {
    const ack = await push(client, offlineBill());
    assert.equal(ack.status, "rejected", JSON.stringify(ack));
    assert.equal(ack.error_code, "DEPENDENCY_MISSING", ack.message);
    assert.doesNotMatch(ack.message, /POS sale items require product, lot and quantity/);
    // The shopkeeper reads this. It must say that it is a wait, not ask anything of them, and
    // carry no raw id.
    assert.match(ack.message, /has not reached the cloud yet/i);
    assert.match(ack.message, /sent again by itself/i);
    assert.doesNotMatch(ack.message, new RegExp(OFFLINE_LOT_REF, "i"));
    assert.equal(
      statements.filter(({ sql }) => /^INSERT INTO sync_processed_operations/i.test(sql)).length, 0,
      "a stored refusal is answered from the row forever, which is what lost the 13 bills"
    );
    assert.deepEqual(await stored(), []);
    // Nothing of the bill was attempted either.
    assert.equal(statements.filter(({ sql }) => /^INSERT INTO sales /i.test(sql)).length, 0);
  });
});

test("the same bill, pushed again once the purchase has landed, is accepted", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client, stored }) => {
    const ack = await push(client, offlineBill());
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    assert.equal(ack.error_code, null);
    assert.equal(ack.result_payload.sale_id, 900);
    const [row] = await stored();
    assert.equal(row.result_status, "accepted");
  });
});

test("the whole 8 Dec sequence: held while the purchase is queued, accepted once it lands", async () => {
  await withSyncRig({ lotOnCloud: false }, async ({ client, cloud, stored }) => {
    const bill = offlineBill();
    const held = await push(client, bill);
    assert.equal(held.error_code, "DEPENDENCY_MISSING", held.message);
    assert.deepEqual(await stored(), [], "nothing written, so the next push judges it afresh");

    // The purchase replay lands and the lots appear.
    cloud.lotOnCloud = true;

    // The device retries the same operation_id, exactly as it did on 8 Dec.
    const retried = await push(client, bill);
    assert.equal(retried.status, "accepted", JSON.stringify(retried));
    assert.equal(retried.result_payload.sale_id, 900);
    assert.equal((await stored())[0].result_status, "accepted");
  });
});

// ---------------------------------------------------------------------------------------------
// 3. Every line shape the counter can actually send
// ---------------------------------------------------------------------------------------------

/*
 * The 26 Dec 2026 lesson, written as a gate rather than a promise.
 *
 * A POS line's shape is decided on the device and judged in the cloud, and the two are edited in
 * different files. On 25 Dec the device stopped naming a lot for the mixed pile; the cloud's gate
 * still demanded one; the suite stayed green because a test here asserted the old answer. Three
 * real bills were refused for good.
 *
 * So every shape the counter can send gets a case here, and a new shape means a new case in the
 * same change. If a device change is ever made without the cloud half, this fails instead of the
 * shop finding out at the till. The shapes come from `frontend/src/App.jsx` (the cart line) and
 * `src-tauri/src/local_db.rs` (`sale_snapshot_for_cloud`, which strips the lot off a line that
 * allocated itself).
 *
 * 2 Jan 2027: an EDITED bill now sends these same shapes. A pile line used to be pinned to the
 * first of its lots when the bill was reopened (`saleEditLineLots`), so the cloud only ever saw
 * shape 1 on an edit; it now arrives as shapes 2 and 3 as well. The edit path does not run the
 * gate below at all -- see the test under this list, which is what holds that true.
 */
const COUNTER_LINE_SHAPES = [
  ["a lot the cashier picked", { product_id: `product-${PRODUCT_ID}`, inventory_batch_id: OFFLINE_LOT_REF, quantity: 2, selling_rate: 100 }],
  ["the mixed pile, no lot named", { product_id: `product-${PRODUCT_ID}`, quantity: 2, selling_rate: 100 }],
  ["a pile line that allocated itself, lot stripped by the device", {
    product_id: `product-${PRODUCT_ID}`, quantity: 2, selling_rate: 100,
    lot_allocations: [{ inventory_batch_id: LOT_ID, quantity: 2 }],
  }],
];

for (const [shape, item] of COUNTER_LINE_SHAPES) {
  test(`the cloud takes a bill whose line is ${shape}`, async () => {
    await withSyncRig({ lotOnCloud: true }, async ({ client }) => {
      const ack = await push(client, offlineBill({ operationId: `op-shape-${shape.replace(/\W+/g, "-")}`, items: [item] }));
      assert.equal(ack.status, "accepted", `${shape}: ${JSON.stringify(ack)}`);
    });
  });
}

/*
 * The edited bill's lines go straight to `normalizeSyncSaleItems` and `buildSalePayload`, which
 * allocate a lotless line oldest lot first. They must never be put behind the "require product,
 * lot and quantity" gate above: a bill edited on the counter (an item added, or a pile line left
 * on "Oldest lot first") names no lot on purpose, and a gate there would refuse it for good --
 * the stored-refusal trap this whole file exists for.
 */
test("an edited bill's lines are not judged by the new-bill lot gate", () => {
  const source = require("node:fs").readFileSync(require.resolve("./server.js"), "utf8");
  const editPath = source.slice(source.indexOf("const processPosSaleEditOperation"));
  const editBody = editPath.slice(0, editPath.indexOf("\nconst ", 1));
  assert.ok(editBody.includes("normalizeSyncSaleItems"), "the edit resolves its ids the same way a new bill does");
  assert.ok(
    !editBody.includes("POS sale items require product, lot and quantity"),
    "an edited line that names no lot is the pile, not a malformed line",
  );
});

// ---------------------------------------------------------------------------------------------
// 2. A malformed line is still final
// ---------------------------------------------------------------------------------------------

test("a line whose quantity is not a number is still a stored VALIDATION_ERROR", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client, stored }) => {
    const ack = await push(client, offlineBill({
      items: [{ product_id: `product-${PRODUCT_ID}`, inventory_batch_id: OFFLINE_LOT_REF, quantity: "two kilos", selling_rate: 100 }],
    }));
    assert.equal(ack.status, "rejected", JSON.stringify(ack));
    assert.equal(ack.error_code, "VALIDATION_ERROR");
    assert.equal(ack.message, "POS sale items require product, lot and quantity");
    const [row] = await stored();
    assert.equal(row.result_status, "rejected", "waiting cannot mend this one, so the verdict is kept");
  });
});

/*
 * 26 Dec 2026. Since the mixed pile (25 Dec, `local/loosePileSale.js`) a POS line names no lot on
 * purpose: old and new crates are one pile, so the till cannot say which crate the kilos came
 * from, and the stock comes off the oldest lot first. This gate predated the pile and refused such
 * a bill outright -- three of the shop's real bills sat on the counter that evening, refused for
 * good, with no retry that could mend them.
 */
test("a line that names no lot at all is billed from the pile, not refused", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client, stored }) => {
    const ack = await push(client, offlineBill({
      items: [{ product_id: `product-${PRODUCT_ID}`, quantity: 2, selling_rate: 100 }],
    }));
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    assert.equal(ack.result_payload.sale_id, 900);
    assert.equal((await stored())[0].result_status, "accepted");
  });
});

test("a pile line still cannot take more than the shop has", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client }) => {
    // 40 on the shelf across the pile's lots; the bill asks for 50. Letting a lotless line through
    // the gate must not let it through the stock check that follows it.
    const ack = await push(client, offlineBill({
      items: [{ product_id: `product-${PRODUCT_ID}`, quantity: 50, selling_rate: 100 }],
    }));
    assert.notEqual(ack.status, "accepted", JSON.stringify(ack));
    assert.match(String(ack.message || ""), /stock/i);
  });
});

test("a line with no product and no reference is still a stored VALIDATION_ERROR", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client, stored }) => {
    const ack = await push(client, offlineBill({
      items: [{ quantity: 2, selling_rate: 100 }],
    }));
    assert.equal(ack.error_code, "VALIDATION_ERROR", ack.message);
    assert.equal(ack.message, "POS sale items require product, lot and quantity");
    const [row] = await stored();
    assert.equal(row.result_status, "rejected");
  });
});

test("a line that names a product the cloud has not got yet is held, not refused for good", async () => {
  await withSyncRig({ lotOnCloud: false }, async ({ client, stored }) => {
    const ack = await push(client, offlineBill({
      items: [{ product_id: "offline-product-8dec-1", quantity: 2, selling_rate: 100 }],
    }));
    assert.equal(ack.error_code, "DEPENDENCY_MISSING", ack.message);
    assert.deepEqual(await stored(), []);
  });
});

test("a zero quantity is held as a conflict for a person to look at, as it always was", async () => {
  await withSyncRig({ lotOnCloud: true }, async ({ client }) => {
    const ack = await push(client, offlineBill({
      items: [{ product_id: `product-${PRODUCT_ID}`, inventory_batch_id: OFFLINE_LOT_REF, quantity: 0, selling_rate: 100 }],
    }));
    assert.equal(ack.status, "conflict", JSON.stringify(ack));
    assert.match(ack.message, /Invalid POS item quantity/);
  });
});

// ---------------------------------------------------------------------------------------------
// 3. A refusal already written down is judged again -- for a new bill only
// ---------------------------------------------------------------------------------------------

const REFUSED_ROW = {
  operation_id: "op-8dec-0001",
  result_status: "rejected",
  result_payload: { error_code: "VALIDATION_ERROR", message: "POS sale items require product, lot and quantity" },
};

test("a stored rejection on a new bill is judged again, and the acceptance replaces it", async () => {
  await withSyncRig({ lotOnCloud: true, seed: [REFUSED_ROW] }, async ({ client, statements, stored }) => {
    const ack = await push(client, offlineBill());
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const store = statements.find(({ sql }) => /^INSERT INTO sync_processed_operations/i.test(sql));
    assert.match(store.sql, /DO UPDATE SET/i);
    const [row] = await stored();
    assert.equal(row.result_status, "accepted");
    assert.equal(row.result_payload.result_payload.sale_id, 900);
  });
});

test("a stored rejection on an edit or a cancel keeps its stored answer", async () => {
  for (const operation_type of ["SALE_EDIT", "SALE_CANCEL"]) {
    await withSyncRig({ lotOnCloud: true, seed: [REFUSED_ROW] }, async ({ client, statements, stored }) => {
      const ack = await push(client, offlineBill({ operation_type }));
      assert.equal(ack.status, "rejected", `${operation_type}: ${JSON.stringify(ack)}`);
      assert.equal(ack.message, "POS sale items require product, lot and quantity");
      assert.equal(statements.length, 1, `${operation_type}: nothing ran after the replay lookup`);
      assert.equal((await stored())[0].result_status, "rejected");
    });
  }
});

test("a stored acceptance is never judged again, and never overwritten", async () => {
  const accepted = {
    operation_id: "op-8dec-0001",
    result_status: "accepted",
    result_payload: { message: "POS sale synced", result_payload: { sale_id: 870, invoice_no: "081226-004" } },
  };
  await withSyncRig({ lotOnCloud: true, seed: [accepted] }, async ({ client, statements, stored }) => {
    const ack = await push(client, offlineBill());
    assert.equal(ack.status, "accepted");
    assert.equal(ack.result_payload.sale_id, 870, "the first answer's bill id is handed back, not a second bill's");
    assert.equal(statements.length, 1, "nothing ran after the replay lookup");
    const [row] = await stored();
    assert.equal(row.result_payload.result_payload.sale_id, 870);
  });
});

test("a stored refusal cannot be replaced by a later push once it has been accepted", async () => {
  // The guard belongs to the UPDATE itself, not to the caller: two counters pushing the same
  // operation_id in the same minute must not be able to re-open an accepted bill.
  await withSyncRig({ lotOnCloud: true, seed: [REFUSED_ROW] }, async ({ client, stored }) => {
    await push(client, offlineBill());
    assert.equal((await stored())[0].result_status, "accepted");
    await client.query(
      `INSERT INTO sync_processed_operations (
         operation_id, device_id, company_id, branch_id, entity_type, entity_id, result_status, result_payload, processed_at
       ) VALUES ('op-8dec-0001', 'FZDEV-COUNTER1', 1, 1, 'pos_sale', 'offline-invoice-8dec-1', 'rejected', '{}'::jsonb, CURRENT_TIMESTAMP)
       ON CONFLICT (operation_id) DO UPDATE SET result_status = EXCLUDED.result_status
       WHERE sync_processed_operations.result_status IN ('conflict', 'rejected')`,
      []
    );
    assert.equal((await stored())[0].result_status, "accepted", "an accepted row is never replaced");
  });
});
