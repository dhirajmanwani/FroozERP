// Which lot a hurried tap at the counter takes (lotPickPlan.js), and the App.jsx wiring that puts
// it on screen. Decision only: nothing here bills, saves or sends.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LOT_PICK,
  lotPickEnterTarget,
  lotPickPlan,
  oldestSellableLot,
  orderLotsForPicking,
} from "./lotPickPlan.js";

const lot = (id, date, remaining = 10, name = `lot ${id}`) => ({
  id,
  purchase_date: date,
  remaining_qty: remaining,
  lot_name: name,
});

test("the oldest sellable lot is the oldest dated lot that still has stock", () => {
  const lots = [lot("2", "2026-12-20"), lot("1", "2026-12-12"), lot("3", "2026-12-24")];
  assert.equal(oldestSellableLot(lots).id, "1");
});

test("a lot with no stock left is not the oldest sellable lot", () => {
  assert.equal(oldestSellableLot([lot("1", "2026-12-12", 0), lot("2", "2026-12-20")]).id, "2");
});

test("an undated lot is never marked oldest, even as the only lot", () => {
  assert.equal(oldestSellableLot([lot("1", "")]), null);
  assert.equal(oldestSellableLot([{ id: "1", remaining_qty: 5 }]), null);
  assert.equal(oldestSellableLot([lot("1", ""), lot("2", "2026-12-20")]).id, "2");
});

test("two crates of the same day mark the same winner every time", () => {
  const first = oldestSellableLot([lot("b", "2026-12-12", 5, "Apple-2"), lot("a", "2026-12-12", 5, "Apple-1")]);
  const again = oldestSellableLot([lot("a", "2026-12-12", 5, "Apple-1"), lot("b", "2026-12-12", 5, "Apple-2")]);
  assert.equal(first.id, "a");
  assert.equal(again.id, "a");
});

test("one sellable lot is not a question: the tap bills it and opens no picker", () => {
  const plan = lotPickPlan({ lots: [lot("1", "2026-12-20")], mode: "ASK_MULTIPLE" });
  assert.equal(plan.action, LOT_PICK.AUTO);
  assert.equal(plan.lot.id, "1");
});

test("more than one lot asks, and the plan itself chooses none of them", () => {
  const plan = lotPickPlan({ lots: [lot("2", "2026-12-20"), lot("1", "2026-12-12")], mode: "ASK_MULTIPLE" });
  assert.equal(plan.action, LOT_PICK.ASK);
  assert.equal(plan.lot, null);
});

test("'Use the oldest lot first' still never picks between lots of different quality", () => {
  const plan = lotPickPlan({ lots: [lot("2", "2026-12-20"), lot("1", "2026-12-12")], mode: "AUTO_FIFO" });
  assert.equal(plan.action, LOT_PICK.ASK);
  assert.equal(plan.lot, null);
});

test("manual mode asks even for one lot, and no lot at all says so", () => {
  assert.equal(lotPickPlan({ lots: [lot("1", "2026-12-20")], mode: "MANUAL" }).action, LOT_PICK.ASK);
  assert.equal(lotPickPlan({ lots: [], mode: "ASK_MULTIPLE" }).action, LOT_PICK.NONE);
  assert.equal(lotPickPlan({ lots: [], mode: "MANUAL" }).action, LOT_PICK.NONE);
});

test("rows run oldest first with undated lots last, and only the oldest is marked", () => {
  const lots = [lot("3", "2026-12-24"), lot("9", ""), lot("1", "2026-12-12"), lot("2", "2026-12-20")];
  const rows = orderLotsForPicking(lots, { oldest: lots[2] });
  assert.deepEqual(rows.map((row) => row.lot.id), ["1", "2", "3", "9"]);
  assert.deepEqual(rows.map((row) => row.sellFirst), [true, false, false, false]);
});

test("a search that hid the oldest lot marks no row at all", () => {
  const rows = orderLotsForPicking([lot("2", "2026-12-20"), lot("3", "2026-12-24")], { oldest: lot("1", "2026-12-12") });
  assert.deepEqual(rows.map((row) => row.sellFirst), [false, false]);
});

test("with no oldest lot known, no row is marked and the order still holds", () => {
  const rows = orderLotsForPicking([lot("1", ""), lot("2", "2026-12-20")], { oldest: null });
  assert.deepEqual(rows.map((row) => row.lot.id), ["2", "1"]);
  assert.deepEqual(rows.map((row) => row.sellFirst), [false, false]);
});

test("ordering never reorders the caller's own array", () => {
  const lots = [lot("3", "2026-12-24"), lot("1", "2026-12-12")];
  orderLotsForPicking(lots, { oldest: lots[1] });
  assert.deepEqual(lots.map((row) => row.id), ["3", "1"]);
});

test("Enter takes the one lot left after a search, and nothing while there is a choice", () => {
  const rows = orderLotsForPicking([lot("1", "2026-12-12"), lot("2", "2026-12-20")], { oldest: null });
  assert.equal(lotPickEnterTarget(rows), null);
  assert.equal(lotPickEnterTarget(rows.slice(0, 1)).id, "1");
  assert.equal(lotPickEnterTarget([]), null);
});

test("Enter never takes a lot that cannot be sold", () => {
  const rows = orderLotsForPicking([lot("1", "2026-12-12"), lot("2", "2026-12-20")], { oldest: null });
  assert.equal(lotPickEnterTarget(rows, { isSelectable: (one) => one.id === "2" }).id, "2");
  assert.equal(lotPickEnterTarget(rows.slice(0, 1), { isSelectable: () => false }), null);
});

// --- the App.jsx wiring -------------------------------------------------------------------

const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

test("POS asks the plan what a tap does instead of opening the picker itself", () => {
  assert.match(app, /lotPickPlan\(\{/);
  assert.match(app, /LOT_PICK\.AUTO/);
  assert.match(app, /LOT_PICK\.NONE/);
});

test("the picker's rows and its oldest mark come from the product's own lots", () => {
  assert.match(app, /orderLotsForPicking\(/);
  assert.match(app, /oldestSellableLot\(/);
});

test("Enter in the picker takes the one lot left, not whatever row is first", () => {
  assert.match(app, /lotPickEnterTarget\(/);
  assert.doesNotMatch(app, /addProduct\(lotSelectorProduct, lotSelectorLots\[0\]\)/);
});
