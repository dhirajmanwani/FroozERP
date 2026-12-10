import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { productStockKeyResolver, wasteEntryProductId } from "./wasteStock.js";

test("a lot naming its product by the other form of id lands on that product", () => {
  const products = [
    { id: "product-12", product_name: "Apple" },
    { id: "13", global_id: "product-13", product_name: "Kiwi" },
  ];
  const keyFor = productStockKeyResolver(products);
  assert.equal(keyFor({ product_id: "product-12" }), "product-12");
  assert.equal(keyFor({ product_id: "product-13" }), "13", "a snapshot lot finds the cloud row");
  assert.equal(keyFor({ product_id: "99", product_global_id: "product-12" }), "product-12");
  assert.equal(keyFor({ product_id: "4" }), "", "unknown stays unknown");
});

test("the waste entry sends the id as picked, never NaN", () => {
  assert.equal(wasteEntryProductId("product-12"), "product-12");
  assert.equal(wasteEntryProductId(" 004 "), "004");
});

test("App wires both into the Waste screen", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("function WasteManagementModule(");
  const body = app.slice(start, app.indexOf("\nfunction ", start + 1));
  assert.match(body, /const productKeyForLot = productStockKeyResolver\(products\);/);
  assert.match(body, /product_id: wasteEntryProductId\(draft\.product_id\)/);
  assert.doesNotMatch(body, /Number\(draft\.product_id\)/);
});

test("the waste lot list: the chosen product's lots with stock, oldest first", async () => {
  const { wasteLotChoices } = await import("./wasteStock.js");
  const products = [{ id: "product-abc", global_id: "product-abc", product_name: "Apple", unit: "KG" }];
  const inventory = [
    { id: "purchase-lot-2", product_id: "product-abc", lot_name: "Lot B", remaining_qty: 4, purchase_date: "2026-12-03" },
    { id: "purchase-lot-1", product_id: "product-abc", lot_name: "Lot A", remaining_qty: 2.5, purchase_date: "2026-12-01" },
    { id: "purchase-lot-3", product_id: "product-abc", lot_name: "Lot C", remaining_qty: 0, purchase_date: "2026-11-01" },
    { id: "purchase-lot-4", product_id: "product-abc", lot_name: "Lot D", remaining_qty: 3, purchase_date: "2026-11-02", batch_status: "CANCELLED" },
    { id: "purchase-lot-5", product_id: "product-xyz", lot_name: "Other", remaining_qty: 9, purchase_date: "2026-11-01" },
  ];
  const lots = wasteLotChoices({ inventory, products, productId: "product-abc", unit: "KG" });
  assert.deepEqual(lots.map((lot) => lot.id), ["purchase-lot-1", "purchase-lot-2"]);
  assert.equal(lots[0].label, "Lot A · 2.5 kg left");
  assert.deepEqual(wasteLotChoices({ inventory, products, productId: "" }), []);
});

test("the register says which lot the waste came from, and never guesses for an old entry", async () => {
  const { describeWasteLots } = await import("./wasteStock.js");
  assert.deepEqual(describeWasteLots({ lot_allocations: null }), { text: "Not recorded", recorded: false });
  assert.deepEqual(describeWasteLots({}), { text: "Not recorded", recorded: false });
  assert.deepEqual(describeWasteLots({ lot_allocations: [{ lot_name: "Lot A", quantity: 2 }] }, "KG"), { text: "Lot A", recorded: true });
  assert.equal(describeWasteLots({ lot_allocations: [{ lot_name: "Lot A", quantity: 2 }, { lot_name: "Lot B", quantity: 1 }] }, "KG").text, "Lot A 2 kg, Lot B 1 kg");
});

test("App and server: waste takes the chosen lot and records which lots it came from", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const server = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.match(app, /inventory_batch_id: draft\.inventory_batch_id \|\| undefined,/);
  assert.match(app, /wasteLotChoices\(\{ inventory, products, productId: draft\.product_id, unit: draftProduct\?\.unit \}\)/);
  assert.match(app, /\["Date", "Product", "Lot", "Type", "Quantity", "Cost", "Notes", "Status", ""\]/);
  // The register shows what was cancelled rather than hiding it (migration 036): every total
  // excludes a cancelled entry, but a correction nobody can see is a correction nobody trusts.
  assert.match(app, /const cancelled = String\(entry\.waste_status \|\| "ACTIVE"\)\.toUpperCase\(\) === "CANCELLED";/);
  assert.match(app, /waste-entry-cancelled/);
  // The reason is asked for in the row, not through a browser prompt the desktop shell can refuse.
  assert.match(app, /aria-label="Why is this entry being cancelled\?"/);
  assert.doesNotMatch(app, /window\.prompt/);
  assert.match(server, /code: "WASTE_LOT_SHORT"/);
  assert.match(server, /lot_allocations/);
  assert.match(server, /ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS lot_allocations JSONB;/);
});
