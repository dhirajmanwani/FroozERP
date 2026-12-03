import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { lineAddQuantity, lineAddStart } from "./cartLineAdd.js";
import { SCALE_STATES } from "./weighingScale.js";

test("a kg line adds the typed weight, to 3 decimals, with no float tail", () => {
  assert.deepEqual(lineAddQuantity({ existing: "0.89", added: "1", unit: "KG" }), { ok: true, before: 0.89, added: 1, quantity: 1.89 });
  assert.equal(lineAddQuantity({ existing: 2.1, added: "0.2", unit: "kg" }).quantity, 2.3);
  assert.equal(lineAddQuantity({ existing: "", added: "1.250", unit: "KG" }).quantity, 1.25);
});

test("a counted line adds whole units only", () => {
  assert.equal(lineAddQuantity({ existing: "2", added: "1", unit: "PIECE" }).quantity, 3);
  assert.match(lineAddQuantity({ existing: "2", added: "1.5", unit: "DOZEN" }).message, /sold whole/);
});

test("nothing that is not a positive number is added", () => {
  for (const added of ["", "  ", "0", "-1", "abc", "1e3", "1,5"]) {
    assert.equal(lineAddQuantity({ existing: 1, added, unit: "KG" }).ok, false, added);
  }
  assert.match(lineAddQuantity({ existing: 1, added: "1.2345", unit: "KG" }).message, /3 decimals/);
  assert.equal(lineAddQuantity({ existing: 1, added: "", unit: "KG" }).message, "Type the kg to add.");
});

test("the box starts at a steady, unused scale weight for kg, and at 1 for counted items", () => {
  const live = { state: SCALE_STATES.LIVE, steady: true, kg: 2.8, readingId: "r7" };
  assert.equal(lineAddStart({ unit: "KG", scaleView: live }), "2.8");
  assert.equal(lineAddStart({ unit: "KG", scaleView: live, takenReadingId: "r7" }), "", "a weight already used is not offered again");
  assert.equal(lineAddStart({ unit: "KG", scaleView: { ...live, steady: false } }), "");
  assert.equal(lineAddStart({ unit: "KG" }), "");
  assert.equal(lineAddStart({ unit: "BOX", scaleView: live }), "1");
});

test("App.jsx: every bill line has a + by its quantity that adds through updateCartItem", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /aria-label=\{`Add more \$\{item\.product_name\}`\}/);
  assert.match(app, /const result = lineAddQuantity\(\{ existing: target\.quantity, added: lineAdd\.value, unit: target\.unit \}\);/);
  assert.match(app, /updateCartItem\(target\.line_id, "quantity", String\(result\.quantity\)\) !== true/);
});
