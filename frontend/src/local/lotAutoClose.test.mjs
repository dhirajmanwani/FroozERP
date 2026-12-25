import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  LOT_AUTO_CLOSE_MAX_KG,
  autoCloseLimitInWords,
  autoCloseLotNote,
  gramsInWords,
  isAutoCloseLeftover,
  isWeighedUnit,
  lotHasAutoCloseLeftover,
  tinyLeftoverCleanupResult,
  tinyLeftoverCleanupView,
} from "./lotAutoClose.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("the counter's limit is the same 50 g the backend decides by", () => {
  assert.equal(LOT_AUTO_CLOSE_MAX_KG, 0.05);
  const server = readFileSync(path.join(repoRoot, "backend/server.js"), "utf8");
  const match = server.match(/const LOT_AUTO_CLOSE_MAX_KG = ([0-9.]+);/);
  assert.ok(match, "backend/server.js must declare LOT_AUTO_CLOSE_MAX_KG");
  assert.equal(
    Number(match[1]),
    LOT_AUTO_CLOSE_MAX_KG,
    "the frontend's copy of the limit has drifted from the backend's, which is the one that decides"
  );
});

test("grams are spoken as grams, never as a tail of decimals", () => {
  assert.equal(gramsInWords(0.03), "30 g");
  assert.equal(gramsInWords(0.0046), "5 g");
  assert.equal(gramsInWords(1.25), "1,250 g");
  assert.equal(gramsInWords(null), "");
  assert.equal(autoCloseLimitInWords(), "50 g");
});

test("only a kilo product can have a weighing difference", () => {
  assert.equal(isWeighedUnit("KG"), true);
  assert.equal(isWeighedUnit(" kg "), true);
  assert.equal(isWeighedUnit("BOX"), false);
  assert.equal(isWeighedUnit("PIECE"), false);
  assert.equal(isWeighedUnit(null), false);
});

test("a kilo lot left holding 30 g out of 10 kg is one the system closes", () => {
  assert.equal(isAutoCloseLeftover({ balance: 0.03, unit: "KG", openingQty: 10 }), true);
});

test("300 g is fruit and is left alone", () => {
  assert.equal(isAutoCloseLeftover({ balance: 0.3, unit: "KG", openingQty: 10 }), false);
});

test("exactly 50 g still closes, 51 g does not", () => {
  assert.equal(isAutoCloseLeftover({ balance: 0.05, unit: "KG", openingQty: 10 }), true);
  assert.equal(isAutoCloseLeftover({ balance: 0.051, unit: "KG", openingQty: 10 }), false);
});

test("a lot that arrived holding grams and has sold nothing is never closed", () => {
  assert.equal(isAutoCloseLeftover({ balance: 0.03, unit: "KG", openingQty: 0.03 }), false);
});

test("a piece, box or dozen lot is never closed, however little is left", () => {
  for (const unit of ["PIECE", "BOX", "DOZEN"]) {
    assert.equal(isAutoCloseLeftover({ balance: 0.03, unit, openingQty: 10 }), false);
  }
});

test("an empty, a cancelled, or an unreadable lot is not a leftover", () => {
  assert.equal(isAutoCloseLeftover({ balance: 0, unit: "KG", openingQty: 10 }), false);
  assert.equal(isAutoCloseLeftover({ balance: 0.03, unit: "KG", openingQty: 10, status: "CANCELLED" }), false);
  assert.equal(isAutoCloseLeftover({ balance: "abc", unit: "KG", openingQty: 10 }), false);
  // No opening quantity means the app cannot tell "sold down to grams" from "arrived as grams",
  // so it says nothing and leaves the decision to the cloud, which re-reads the row.
  assert.equal(isAutoCloseLeftover({ balance: 0.03, unit: "KG" }), false);
});

test("a lot row is read in either of its two shapes", () => {
  assert.equal(lotHasAutoCloseLeftover({ balance_qty: 0.02, purchase_qty: 5, unit: "KG" }), true);
  assert.equal(lotHasAutoCloseLeftover({ remaining_qty: 0.02, purchase_qty: 5 }, "KG"), true);
  assert.equal(lotHasAutoCloseLeftover({ remaining_qty: 2, purchase_qty: 5 }, "KG"), false);
});

test("the stock row's note says what will happen, and nothing at all for every other lot", () => {
  assert.equal(
    autoCloseLotNote({ balance_qty: 0.03, purchase_qty: 10, unit: "KG" }),
    "30 g left — closes itself"
  );
  assert.equal(autoCloseLotNote({ balance_qty: 3, purchase_qty: 10, unit: "KG" }), "");
});

test("the clean-up view reads the server's own count, not the sample list it sends", () => {
  const view = tinyLeftoverCleanupView({
    lot_count: 60,
    total_quantity: 1.2,
    total_value: 96.5,
    more_lots: 10,
    lots: [{ lot_id: 1, lot_name: "OLD-A", quantity: 0.03 }],
  });
  assert.equal(view.ok, true);
  assert.equal(view.ready, true);
  assert.equal(view.lotCount, 60);
  assert.equal(view.moreLots, 10);
  assert.equal(view.lots[0].grams, "30 g");
  assert.match(view.message, /60 lots are holding 1,200 g in all, worth ₹96.50/);
});

test("nothing to clean up says so in words", () => {
  const view = tinyLeftoverCleanupView({ lot_count: 0, total_quantity: 0, total_value: 0, lots: [] });
  assert.equal(view.ok, true);
  assert.equal(view.ready, false);
  assert.match(view.message, /nothing to clean up/i);
});

test("a payload that could not be read is an error state, never a zero", () => {
  for (const payload of [null, undefined, "boom", {}, { lot_count: "many" }]) {
    const view = tinyLeftoverCleanupView(payload);
    assert.equal(view.ok, false, `${JSON.stringify(payload)} must not read as a clean zero`);
    assert.equal(view.lotCount, null);
    assert.match(view.message, /could not be read/i);
  }
});

test("the result after a clean-up names what it closed", () => {
  const done = tinyLeftoverCleanupResult({ closed_lot_count: 2, total_quantity: 0.042, total_value: 3.6 });
  assert.equal(done.ok, true);
  assert.equal(done.closed, 2);
  assert.match(done.message, /2 lots closed\. 42 g in all, worth ₹3.60, written off as tol ka farak\./);

  const none = tinyLeftoverCleanupResult({ closed_lot_count: 0 });
  assert.equal(none.ok, true);
  assert.match(none.message, /nothing was closed\. Your stock is unchanged\./);

  const unreadable = tinyLeftoverCleanupResult({});
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.message, /could not read what it closed/i);
});
