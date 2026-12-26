import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PACK_KIND, computeBoxPurchase, computePackPurchase, describeBoxPurchase, describeBoxRounding, describePackPurchase } from "./boxPurchase.js";

const money = (value) => `₹${Number(value).toFixed(2)}`;

test("the owner's own example: one 10 kg box at 1150 is 115 a kilo", () => {
  const result = computeBoxPurchase({ boxes: "1", weightPerBox: "10", pricePerBox: "1150" });
  assert.equal(result.ready, true);
  assert.equal(result.rate, 115);
  assert.equal(result.quantity, 10);
  assert.equal(result.perBoxAmount, 1150);
  assert.equal(result.amount, 1150);
  assert.equal(result.roundingNote, null);
});

test("the quantity and the amount follow the number of boxes", () => {
  const two = computeBoxPurchase({ boxes: "2", weightPerBox: "10", pricePerBox: "1150" });
  assert.equal(two.quantity, 20);
  assert.equal(two.rate, 115);
  assert.equal(two.amount, 2300);
  const three = computeBoxPurchase({ boxes: "3", weightPerBox: "10", pricePerBox: "1150" });
  assert.equal(three.quantity, 30);
  assert.equal(three.amount, 3450);
});

test("a rate per unit fills in the price of one box", () => {
  const result = computeBoxPurchase({ boxes: "2", weightPerBox: "10", ratePerUnit: "115" });
  assert.equal(result.ready, true);
  assert.equal(result.perBoxAmount, 1150);
  assert.equal(result.rate, 115);
  assert.equal(result.quantity, 20);
  assert.equal(result.amount, 2300);
});

test("the price of one box wins when both money boxes are typed", () => {
  const result = computeBoxPurchase({ boxes: "1", weightPerBox: "10", pricePerBox: "1200", ratePerUnit: "115" });
  assert.equal(result.rate, 120);
  assert.equal(result.perBoxAmount, 1200);
});

test("no weight: the box is the unit itself", () => {
  const result = computeBoxPurchase({ boxes: "3", weightPerBox: "", pricePerBox: "1150" });
  assert.equal(result.ready, true);
  assert.equal(result.weightPerBox, null);
  assert.equal(result.quantity, 3);
  assert.equal(result.rate, 1150);
  assert.equal(result.amount, 3450);
});

test("a rate that does not divide evenly says what the bill will come to", () => {
  const result = computeBoxPurchase({ boxes: "1", weightPerBox: "9.5", pricePerBox: "1150" });
  assert.equal(result.ready, true);
  assert.equal(result.rate, 121.05);
  assert.equal(result.quantity, 9.5);
  assert.ok(Math.abs(result.amount - 1149.975) <= 0.005, `amount was ${result.amount}`);
  assert.ok(result.roundingNote);
  assert.equal(result.roundingNote.boxAmount, 1150);
  assert.equal(result.roundingNote.billAmount, result.amount);
  assert.match(describeBoxRounding(result, { money }), /₹1149\.9[78]/);
  assert.match(describeBoxRounding(result, { money }), /₹1150\.00/);
});

test("fractional quantities keep three decimals", () => {
  const result = computeBoxPurchase({ boxes: "3", weightPerBox: "2.125", pricePerBox: "500" });
  assert.equal(result.quantity, 6.375);
  assert.equal(result.quantityInput, "6.375");
  assert.equal(result.rate, 235.29);
});

test("an empty form waits instead of erroring", () => {
  const empty = computeBoxPurchase({});
  assert.equal(empty.ready, false);
  assert.equal(empty.error, null);
  assert.equal(empty.missing, "Enter how many boxes.");
  const noPrice = computeBoxPurchase({ boxes: "2", weightPerBox: "10" });
  assert.equal(noPrice.ready, false);
  assert.equal(noPrice.error, null);
  assert.equal(noPrice.missing, "Enter the price of one box.");
});

test("a box that cannot be read is an error, never a 0", () => {
  for (const [input, field] of [
    [{ boxes: "abc" }, "purchase-pack-count"],
    [{ boxes: "0" }, "purchase-pack-count"],
    [{ boxes: "-1" }, "purchase-pack-count"],
    [{ boxes: "1", weightPerBox: "0", pricePerBox: "100" }, "purchase-pack-units"],
    [{ boxes: "1", weightPerBox: "abc", pricePerBox: "100" }, "purchase-pack-units"],
    [{ boxes: "1", weightPerBox: "10", pricePerBox: "-5" }, "purchase-pack-price"],
    [{ boxes: "1", weightPerBox: "10", pricePerBox: "abc" }, "purchase-pack-price"],
  ]) {
    const result = computeBoxPurchase(input);
    assert.equal(result.ready, false, JSON.stringify(input));
    assert.ok(result.error, `expected an error for ${JSON.stringify(input)}`);
    assert.equal(result.errorField, field);
    assert.equal(result.quantity, null);
    assert.equal(result.rate, null);
  }
});

test("a rate below half a paisa is refused, not written as 0", () => {
  const result = computeBoxPurchase({ boxes: "1", weightPerBox: "100000", pricePerBox: "0.1" });
  assert.equal(result.ready, false);
  assert.match(result.error, /works out to 0/);
});

test("the sentence reads one box first, then all of them", () => {
  const result = computeBoxPurchase({ boxes: "2", weightPerBox: "10", pricePerBox: "1150" });
  assert.equal(
    describeBoxPurchase(result, { unitName: "Kg", money }),
    "One box 10 Kg x ₹115.00 = ₹1150.00. 2 boxes = 20 Kg, ₹2300.00.",
  );
  const noWeight = computeBoxPurchase({ boxes: "1", pricePerBox: "1150" });
  assert.equal(describeBoxPurchase(noWeight, { unitName: "Box", money }), "One box ₹1150.00. 1 box = 1 Box, ₹1150.00.");
  assert.equal(describeBoxPurchase(computeBoxPurchase({}), { money }), "");
  assert.equal(describeBoxRounding(result, { money }), "");
});

test("Purchase Entry is wired to the pack helper", () => {
  const source = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /computePackPurchase/);
  assert.match(source, /describePackPurchase/);
  assert.match(source, /purchase-pack-count/);
  assert.match(source, /purchase-pack-boxes/);
  assert.match(source, /purchase-pack-units/);
  assert.match(source, /purchase-pack-price/);
});

// --- Packs: pieces in a box, and boxes in a carton (owner, 26 Dec 2026) --------------------------

test("a box of pieces: 20 dragon in a box at ₹600 is ₹30 a piece", () => {
  const result = computePackPurchase({ packKind: PACK_KIND.BOX, count: "2", unitsPerBox: "20", pricePerPack: "600" });
  assert.equal(result.ready, true);
  assert.equal(result.unitsPerPack, 20);
  assert.equal(result.rate, 30);
  assert.equal(result.quantity, 40);
  assert.equal(result.amount, 1200);
});

test("a carton of boxes: 12 boxes of 20 pieces is 240 pieces", () => {
  const result = computePackPurchase({
    packKind: PACK_KIND.CARTON,
    count: "1",
    boxesPerCarton: "12",
    unitsPerBox: "20",
    pricePerPack: "2400",
  });
  assert.equal(result.ready, true);
  assert.equal(result.unitsPerPack, 240);
  assert.equal(result.quantity, 240);
  assert.equal(result.rate, 10);
  assert.equal(result.amount, 2400);
  assert.equal(
    describePackPurchase(result, { unitName: "Piece", money }),
    "One carton = 12 boxes x 20 Piece = 240 Piece, ₹2400.00. Rate ₹10.00 per piece.",
  );
});

test("two cartons double the quantity and the amount, never the rate", () => {
  const result = computePackPurchase({ packKind: PACK_KIND.CARTON, count: "2", boxesPerCarton: "12", unitsPerBox: "20", pricePerPack: "2400" });
  assert.equal(result.quantity, 480);
  assert.equal(result.rate, 10);
  assert.equal(result.amount, 4800);
});

test("a carton without its boxes-per-carton waits, and will not guess 1", () => {
  const waitingResult = computePackPurchase({ packKind: PACK_KIND.CARTON, count: "1", unitsPerBox: "20", pricePerPack: "2400" });
  assert.equal(waitingResult.ready, false);
  assert.equal(waitingResult.error, null);
  assert.equal(waitingResult.missingField, "purchase-pack-boxes");
  const refused = computePackPurchase({ packKind: PACK_KIND.CARTON, count: "1", boxesPerCarton: "0", unitsPerBox: "20", pricePerPack: "2400" });
  assert.equal(refused.ready, false);
  assert.equal(refused.errorField, "purchase-pack-boxes");
});

test("a rate per unit fills the pack price in, for a carton too", () => {
  const result = computePackPurchase({ packKind: PACK_KIND.CARTON, count: "1", boxesPerCarton: "12", unitsPerBox: "20", ratePerUnit: "10" });
  assert.equal(result.perPackAmount, 2400);
  assert.equal(result.quantity, 240);
});

test("a carton of boxes nobody weighs: the box is the unit", () => {
  const result = computePackPurchase({ packKind: PACK_KIND.CARTON, count: "1", boxesPerCarton: "12", pricePerPack: "1200" });
  assert.equal(result.unitsPerPack, 12);
  assert.equal(result.quantity, 12);
  assert.equal(result.rate, 100);
  assert.equal(describePackPurchase(result, { unitName: "Box", money }), "One carton = 12 boxes = 12 Box, ₹1200.00. Rate ₹100.00 per box.");
});

test("the old box shape still answers the owner's first example", () => {
  const result = computeBoxPurchase({ boxes: "1", weightPerBox: "10", pricePerBox: "1150" });
  assert.equal(result.rate, 115);
  assert.equal(result.perBoxAmount, 1150);
  assert.equal(result.boxes, 1);
  assert.equal(result.weightPerBox, 10);
});

test("more than one pack keeps the sentence that adds them up", () => {
  const result = computePackPurchase({ packKind: PACK_KIND.BOX, count: "3", unitsPerBox: "20", pricePerPack: "240" });
  assert.equal(result.ready, true);
  assert.equal(
    describePackPurchase(result, { unitName: "Piece", money }),
    "One box = 20 Piece, ₹240.00. 3 boxes = 60 Piece, ₹720.00. Rate ₹12.00 per piece.",
  );
});
