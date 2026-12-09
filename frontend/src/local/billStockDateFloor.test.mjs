import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  billStockDateFloorMessage,
  dateKeyOf,
  lotArrivalDateKey,
  resolveBillStockDateFloor,
} from "./billStockDateFloor.js";

const lot = (id, purchaseDate, extra = {}) => ({ id, product_name: "Alphonso", purchase_date: purchaseDate, ...extra });
const line = (lotId, extra = {}) => ({ inventory_batch_id: lotId, ...extra });

test("a bill dated before its stock arrived is refused, and the floor is that arrival", () => {
  const result = resolveBillStockDateFloor({
    lines: [line("L-1")],
    lots: [lot("L-1", "2026-12-05")],
    billDate: "2026-12-03",
  });
  assert.equal(result.allowed, false);
  assert.equal(result.floorDate, "2026-12-05");
  assert.equal(result.blocking.length, 1);
  assert.equal(result.blocking[0].arrivedOn, "2026-12-05");
});

test("a bill dated on or after the arrival is allowed", () => {
  for (const billDate of ["2026-12-05", "2026-12-06", "2027-01-01"]) {
    const result = resolveBillStockDateFloor({ lines: [line("L-1")], lots: [lot("L-1", "2026-12-05")], billDate });
    assert.equal(result.allowed, true, `${billDate} must be allowed`);
    assert.equal(result.floorDate, "");
    assert.deepEqual(result.blocking, []);
  }
});

test("the floor is the latest arrival on the bill, not the first one found", () => {
  const result = resolveBillStockDateFloor({
    lines: [line("L-1"), line("L-2"), line("L-3")],
    lots: [lot("L-1", "2026-12-04"), lot("L-2", "2026-12-09"), lot("L-3", "2026-12-06")],
    billDate: "2026-12-01",
  });
  assert.equal(result.allowed, false);
  assert.equal(result.floorDate, "2026-12-09");
  assert.equal(result.blocking.length, 3);
});

test("lot ids are matched canonically, never by a loose string compare", () => {
  // CLAUDE.md: `"004"` and `4` are different entities. A lot whose id differs only by padding is a
  // different lot, and must not be the one this check reads an arrival date from.
  const padded = resolveBillStockDateFloor({
    lines: [line("004")],
    lots: [lot("4", "2026-12-05")],
    billDate: "2026-12-03",
  });
  assert.equal(padded.allowed, true, "a different entity must not supply the arrival date");

  const spaced = resolveBillStockDateFloor({
    lines: [line("  L-1  ")],
    lots: [lot("L-1", "2026-12-05")],
    billDate: "2026-12-03",
  });
  assert.equal(spaced.allowed, false, "the same id with stray spaces is the same lot");
});

test("silence never refuses a sale: an unknown lot and a lot with no date both pass", () => {
  const unknown = resolveBillStockDateFloor({ lines: [line("L-9")], lots: [lot("L-1", "2026-12-05")], billDate: "2026-12-01" });
  assert.equal(unknown.allowed, true, "a lot this device cannot find must not stop the counter");

  const undated = resolveBillStockDateFloor({ lines: [line("L-1")], lots: [{ id: "L-1" }], billDate: "2026-12-01" });
  assert.equal(undated.allowed, true, "a lot with no arrival date is not evidence of anything");

  const noLot = resolveBillStockDateFloor({ lines: [{ product_name: "Loose item" }], lots: [], billDate: "2026-12-01" });
  assert.equal(noLot.allowed, true, "a line naming no lot cannot be judged");
});

test("an unreadable bill date is not treated as the year zero", () => {
  for (const billDate of ["", null, undefined, "not a date", "05-12-2026"]) {
    const result = resolveBillStockDateFloor({ lines: [line("L-1")], lots: [lot("L-1", "2026-12-05")], billDate });
    assert.equal(result.allowed, true, `${String(billDate)} must not refuse every lot`);
    assert.equal(result.billDate, "");
  }
});

test("a timestamp is read as its date, in either shape", () => {
  assert.equal(dateKeyOf("2026-12-05T18:45:00"), "2026-12-05");
  assert.equal(dateKeyOf("2026-12-05 18:45:00+00"), "2026-12-05");
  assert.equal(dateKeyOf("2026-12-05"), "2026-12-05");
  assert.equal(dateKeyOf("yesterday"), "");
  const result = resolveBillStockDateFloor({
    lines: [line("L-1")],
    lots: [lot("L-1", "2026-12-05T06:00:00")],
    billDate: "2026-12-04T23:59:00",
  });
  assert.equal(result.allowed, false, "a bill at 23:59 on the 4th is still before stock that came on the 5th");
});

test("the arrival date follows the same field chain the Inventory screen uses", () => {
  assert.equal(lotArrivalDateKey({ purchase_bill_date: "2026-01-01", purchase_date: "2026-02-02" }), "2026-01-01");
  assert.equal(lotArrivalDateKey({ bill_date: "2026-03-03", purchase_date: "2026-04-04" }), "2026-03-03");
  assert.equal(lotArrivalDateKey({ purchase_date: "2026-05-05", created_at: "2026-06-06" }), "2026-05-05");
  assert.equal(lotArrivalDateKey({ created_at: "2026-07-07T10:00:00" }), "2026-07-07");
  assert.equal(lotArrivalDateKey({}), "");
  // Pinned against App.jsx so the two cannot drift into disagreeing about when a lot arrived.
  const source = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(
    source,
    /lot\.purchase_bill_date \|\| lot\.bill_date \|\| lot\.purchase_date \|\| lot\.created_at/,
    "the Inventory screen's BILL date chain changed; lotArrivalDateKey must change with it",
  );
});

test("the refusal says what to go and change, and names no ids", () => {
  const result = resolveBillStockDateFloor({
    lines: [line("L-1", { product_name: "Alphonso" })],
    lots: [lot("L-1", "2026-12-05", { lot_name: "Crate 12" })],
    billDate: "2026-12-03",
  });
  const message = billStockDateFloorMessage(result);
  assert.match(message, /Alphonso \(Crate 12\)/);
  assert.match(message, /05\/12\/2026/, "the day the stock came in");
  assert.match(message, /03\/12\/2026/, "the day the bill is dated");
  assert.match(message, /correct the purchase's date/, "the way out must be in the message");
  assert.doesNotMatch(message, /L-1/, "no ids: the person reading this is at a till");
  assert.equal(billStockDateFloorMessage({ allowed: true, blocking: [] }), "");
  assert.equal(billStockDateFloorMessage(null), "");
});

test("more items on the same bill are counted, not listed", () => {
  const result = resolveBillStockDateFloor({
    lines: [line("L-1"), line("L-2"), line("L-3")],
    lots: [lot("L-1", "2026-12-05"), lot("L-2", "2026-12-06"), lot("L-3", "2026-12-07")],
    billDate: "2026-12-01",
  });
  assert.match(billStockDateFloorMessage(result), /and 2 more items on this bill/);
});

test("POS checkout actually asks this before saving a bill", () => {
  const source = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /resolveBillStockDateFloor/, "the gate must be wired into checkout, not merely written");
  assert.match(source, /billStockDateFloorMessage/, "and its refusal must be the message the cashier sees");
});
