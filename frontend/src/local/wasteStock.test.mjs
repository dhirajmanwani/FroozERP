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

test("the waste screen weighs on the scale, and only when a weight can mean something", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

  // The owner: "uspr weight machine b integrated nahi he". The machinery was all there and wired to
  // POS only, so damaged fruit was weighed on the counter and then typed in here by hand.
  assert.match(app, /const weighable = scaleEnabled && isWeighedUnit\(draftProduct\?\.unit\);/);
  assert.match(app, /const scale = useWeighingScale\(weighable\);/, "polled only while it can help");
  // One switch, not two: the same `enable_weighing_scale` POS reads.
  assert.match(app, /scaleEnabled=\{settingsData\.posSettings\?\.enable_weighing_scale === true\}/);
  assert.match(app, /Use the weighing scale in POS and on the waste screen/, "and the switch says so");

  // The figure comes through `scaleQuantityFor`, which refuses a unit that is not weighed, a scale
  // that is not live, and a pan still settling. Reading `scale.kg` here instead would take a weight
  // mid-swing and record the wrong loss.
  assert.match(app, /const scaleQuantity = scaleQuantityFor\(draftProduct\?\.unit, scale, takenReading\);/);
  const takeWeight = app.slice(app.indexOf("const takeWeight = () => {"), app.indexOf("};", app.indexOf("const takeWeight = () => {")));
  assert.match(takeWeight, /if \(scaleQuantity === null\) return;/, "nothing is taken when there is nothing steady to take");
  assert.doesNotMatch(takeWeight, /scale\.kg/, "the raw reading is never used directly");

  // One weighing is not read twice, and a weight belongs to the fruit it was taken for.
  assert.match(takeWeight, /setTakenReading\(scale\.readingId\);/);
  assert.match(app, /onChange=\{\(event\) => \{ setTakenReading\(null\); setDraft\(\{ \.\.\.draft, product_id: event\.target\.value/);

  // Held rather than dead: the button says why it cannot be pressed, in the scale's own words.
  assert.match(app, /disabled=\{scaleQuantity === null\}/);
  assert.match(app, /title=\{scaleQuantity === null \? scale\.message : /);
});

test("a weight is only offered for fruit sold by weight, and only when the pan is steady", async () => {
  const { scaleQuantityFor, SCALE_STATES } = await import("./weighingScale.js");
  const live = { state: SCALE_STATES.LIVE, kg: 2.5, steady: true, readingId: 9 };

  assert.equal(scaleQuantityFor("KG", live), 2.5);
  // A box or a piece is counted, not weighed: a scale figure there would be a wrong quantity.
  assert.equal(scaleQuantityFor("BOX", live), null);
  assert.equal(scaleQuantityFor("PIECE", live), null);
  assert.equal(scaleQuantityFor("", live), null);
  // Still swinging, not connected, or below zero: nothing is offered.
  assert.equal(scaleQuantityFor("KG", { ...live, steady: false }), null);
  assert.equal(scaleQuantityFor("KG", { ...live, state: SCALE_STATES.OFF }), null);
  assert.equal(scaleQuantityFor("KG", { ...live, kg: 0 }), null, "an empty pan is not a quantity");
  assert.equal(scaleQuantityFor("KG", null), null);
  // The same steady weighing is not handed over twice.
  assert.equal(scaleQuantityFor("KG", live, 9), null);
  assert.equal(scaleQuantityFor("KG", live, 8), 2.5);
});

test("the form refuses more waste than there is, before the press, and says how much is left", async () => {
  const { wasteStockAvailable, wasteQuantityRefusal } = await import("./wasteStock.js");
  // The owner: "manually kitna b waste daal paa rha he, jitna stock me he b nahi." The server has
  // always refused it, so nothing wrong was ever saved -- but the form took any number and only
  // objected after the press.
  const choices = [{ id: "lot-a", left: 10 }, { id: "lot-b", left: 5 }];

  // No lot chosen: the server takes from the oldest first, so the whole shelf is the ceiling.
  assert.equal(wasteStockAvailable(choices), 15);
  // One lot chosen: the server takes from that lot alone, so that lot is the ceiling.
  assert.equal(wasteStockAvailable(choices, "lot-b"), 5);

  assert.equal(wasteQuantityRefusal({ quantity: 15, available: 15 }), "", "exactly what is left is allowed");
  assert.match(wasteQuantityRefusal({ quantity: 16, available: 15, unit: "KG" }), /Only 15 kg/, "and the figure is in the words");
  assert.match(
    wasteQuantityRefusal({ quantity: 6, available: 5, unit: "KG", lotChosen: true }),
    /That lot has only 5 kg left/,
    "a chosen lot is named as the limit, with the way out",
  );
  assert.match(wasteQuantityRefusal({ quantity: 6, available: 5, lotChosen: true }), /choose another lot/);
  assert.match(wasteQuantityRefusal({ quantity: 1, available: 0 }), /nothing left/);

  // Nothing typed yet is not a refusal to show: the box is empty while somebody is still thinking.
  for (const nothing of ["", null, undefined, 0, -1, "banana"]) {
    assert.equal(wasteQuantityRefusal({ quantity: nothing, available: 5 }), "", `"${nothing}" is not a quantity yet`);
  }
});

test("a device that cannot say what is in stock blocks nothing", async () => {
  const { wasteStockAvailable, wasteQuantityRefusal } = await import("./wasteStock.js");
  // No lots known is also what an inventory that has not loaded looks like. A guess of 0 there
  // would block every waste entry on such a device; the server still refuses what it should. The
  // same rule as `active_bill_payments` on a purchase row: missing is unknown, not zero.
  assert.equal(wasteStockAvailable([]), null);
  assert.equal(wasteStockAvailable(null), null);
  assert.equal(wasteStockAvailable([{ id: "lot-a", left: 10 }], "a-lot-not-here"), null);
  for (const unknown of [null, undefined]) {
    assert.equal(wasteQuantityRefusal({ quantity: 9999, available: unknown }), "", "an unknown never refuses");
  }
});

test("App.jsx: the waste box carries the ceiling, and the save is stopped before it is sent", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /const wasteAvailable = wasteStockAvailable\(draftLots, draft\.inventory_batch_id\);/);
  assert.match(app, /const wasteRefusal = wasteQuantityRefusal\(\{/);
  // Refused before the press, where the other quantity checks already are.
  assert.match(app, /if \(wasteRefusal\) \{\s*\n\s*showWasteNotice\(errorNotice\(wasteRefusal, "waste-quantity"\)\);/);
  // And the box itself carries the ceiling -- undefined, never 0, while the stock is unknown.
  assert.match(app, /max=\{wasteAvailable === null \? undefined : wasteAvailable\}/);
});
