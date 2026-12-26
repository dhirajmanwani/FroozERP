// The mixed pile and the crates kept aside from it (loosePileSale.js), the rate they bill at, and
// the App.jsx wiring. Shelf arithmetic only: nothing here bills, saves or sends.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import {
  SHELF_ENTRY,
  isSeparateLot,
  looseLineRate,
  oldestFirst,
  pileLineNote,
  pileLineTag,
  pileLots,
  separateLots,
  shelfEntriesForProduct,
} from "./loosePileSale.js";

const papaya = { id: "p1", product_name: "Papaya", selling_rate: 100, unit: "KG" };
const lot = (id, date, balance = 10, extra = {}) => ({
  id,
  purchase_date: date,
  balance_qty: balance,
  lot_name: `lot ${id}`,
  temporary_sale_rate: 0,
  ...extra,
});

test("the mark is read off a boolean, a 0/1, or the text a row travelled as", () => {
  assert.equal(isSeparateLot({ sell_separately: true }), true);
  assert.equal(isSeparateLot({ sell_separately: 1 }), true);
  assert.equal(isSeparateLot({ sell_separately: "t" }), true);
  assert.equal(isSeparateLot({ sellSeparately: "TRUE" }), true);
  assert.equal(isSeparateLot({ sell_separately: false }), false);
  assert.equal(isSeparateLot({ sell_separately: 0 }), false);
  assert.equal(isSeparateLot({ sell_separately: "f" }), false);
  assert.equal(isSeparateLot({}), false);
});

test("an unreadable mark leaves the crate in the pile, never out of it", () => {
  assert.equal(isSeparateLot({ sell_separately: "maybe" }), false);
  assert.equal(isSeparateLot({ sell_separately: null }), false);
});

test("the pile is every lot that is not kept aside", () => {
  const lots = [lot("1", "2026-12-12"), lot("2", "2026-12-20", 10, { sell_separately: true })];
  assert.deepEqual(pileLots(lots).map((one) => one.id), ["1"]);
  assert.deepEqual(separateLots(lots).map((one) => one.id), ["2"]);
});

test("stock leaves the shelf oldest first, with undated crates last", () => {
  const lots = [lot("3", "2026-12-24"), lot("9", ""), lot("1", "2026-12-12")];
  assert.deepEqual(oldestFirst(lots).map((one) => one.id), ["1", "3", "9"]);
});

test("the pile bills at the newest lot's own rate", () => {
  const lots = [
    lot("1", "2026-12-12", 10, { temporary_sale_rate: 80 }),
    lot("2", "2026-12-24", 10, { temporary_sale_rate: 120 }),
  ];
  assert.equal(looseLineRate({ lots, productRate: 100 }), 120);
});

test("a lot with no rate of its own falls back to the product's rate, and 0 is not a rate", () => {
  const lots = [lot("1", "2026-12-12", 10, { temporary_sale_rate: 80 }), lot("2", "2026-12-24")];
  assert.equal(looseLineRate({ lots, productRate: 100 }), 100);
  assert.equal(looseLineRate({ lots: [], productRate: 100 }), 100);
});

test("the pile's rate matches the server's, lot for lot", async () => {
  const require = createRequire(import.meta.url);
  const { looseLineSellingRate } = require("../../../backend/looseSaleRate.js");
  const cases = [
    { lots: [lot("1", "2026-12-12", 10, { temporary_sale_rate: 80 }), lot("2", "2026-12-24", 10, { temporary_sale_rate: 120 })], product: 100 },
    { lots: [lot("1", "2026-12-12", 10, { temporary_sale_rate: 80 }), lot("2", "2026-12-24")], product: 100 },
    { lots: [lot("1", "2026-12-12")], product: 55 },
    { lots: [], product: 42 },
  ];
  for (const one of cases) {
    // The server is handed the rows oldest first, which is the order it allocates in.
    const server = looseLineSellingRate(oldestFirst(one.lots), one.product);
    assert.equal(looseLineRate({ lots: one.lots, productRate: one.product }), server);
  }
});

test("an ordinary fruit puts one button on the shelf, with the pile's whole stock", () => {
  const lots = [lot("1", "2026-12-12", 8), lot("2", "2026-12-24", 4, { temporary_sale_rate: 120 })];
  const entries = shelfEntriesForProduct({ product: papaya, lots });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, SHELF_ENTRY.PILE);
  assert.equal(entries[0].label, "Papaya");
  assert.equal(entries[0].lotId, null);
  assert.equal(entries[0].stock, 12);
  assert.equal(entries[0].rate, 120);
  assert.equal(entries[0].lotCount, 2);
});

test("a kept-aside crate gets its own button, and the pile's figure leaves it out", () => {
  const lots = [
    lot("1", "2026-12-12", 8),
    lot("2", "2026-12-20", 5, { sell_separately: true, quality_grade: "GOOD", temporary_sale_rate: 180 }),
  ];
  const entries = shelfEntriesForProduct({ product: papaya, lots });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].stock, 8);
  assert.equal(entries[1].kind, SHELF_ENTRY.SEPARATE);
  assert.equal(entries[1].label, "Papaya · Achha");
  assert.equal(entries[1].lotId, "2");
  assert.equal(entries[1].stock, 5);
  assert.equal(entries[1].rate, 180);
});

test("kept-aside crates of one quality share a button and bill the oldest of them first", () => {
  const lots = [
    lot("new", "2026-12-24", 3, { sell_separately: true, quality_grade: "GOOD", temporary_sale_rate: 180 }),
    lot("old", "2026-12-18", 4, { sell_separately: true, quality_grade: "GOOD", temporary_sale_rate: 170 }),
  ];
  const entries = shelfEntriesForProduct({ product: papaya, lots });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].lotCount, 2);
  assert.equal(entries[0].stock, 7);
  assert.equal(entries[0].lotId, "old");
  assert.equal(entries[0].rate, 170);
});

test("a kept-aside crate with no quality set stands alone, named after the lot", () => {
  const lots = [
    lot("a", "2026-12-18", 4, { sell_separately: true }),
    lot("b", "2026-12-20", 2, { sell_separately: true }),
  ];
  const entries = shelfEntriesForProduct({ product: papaya, lots });
  assert.deepEqual(entries.map((entry) => entry.lotId), ["a", "b"]);
  assert.deepEqual(entries.map((entry) => entry.label), ["Papaya · lot a", "Papaya · lot b"]);
});

test("a fruit whose every crate is kept aside puts no pile button on the shelf", () => {
  const entries = shelfEntriesForProduct({
    product: papaya,
    lots: [lot("a", "2026-12-18", 4, { sell_separately: true, quality_grade: "LIGHT" })],
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, SHELF_ENTRY.SEPARATE);
  assert.equal(entries[0].label, "Papaya · Halka");
});

test("a kept-aside crate with no rate of its own still shows the product's, never ₹0", () => {
  const entries = shelfEntriesForProduct({
    product: papaya,
    lots: [lot("a", "2026-12-18", 4, { sell_separately: true, quality_grade: "FAIR" })],
  });
  assert.equal(entries[0].rate, 100);
});

test("the cart line says how the stock is taken, not a lot it cannot know", () => {
  assert.equal(pileLineNote({ lotCount: 1 }), "Oldest stock first");
  assert.equal(pileLineNote({ lotCount: 3 }), "Oldest stock first, across lots");
  // The Lot column is narrow, so the cell carries two words and the sentence is its hover.
  assert.equal(pileLineTag(), "Oldest first");
});

// --- the App.jsx wiring -------------------------------------------------------------------

const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

test("the shelf is built from these entries, so a kept-aside crate has its own button", () => {
  assert.match(app, /shelfEntriesForProduct\(/);
  assert.match(app, /SHELF_ENTRY\.SEPARATE/);
});

test("a tap on the pile bills with no lot at all", () => {
  assert.match(app, /inventory_batch_id: lot \? lot\.id : null/);
  assert.match(app, /pileLineNote\(/);
  assert.match(app, /pileLineTag\(\)/);
});
