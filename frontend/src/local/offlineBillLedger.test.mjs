import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  billDayLabel,
  billNumberParts,
  findBillNumberGaps,
  offlineWorkMessage,
  summariseOfflineWork,
} from "./offlineBillLedger.js";

const bill = (billNo, extra = {}) => ({ bill_no: billNo, sync_status: "synced", total_amount: 100, ...extra });

test("a bill number splits into the day and that day's number on this computer", () => {
  assert.deepEqual(billNumberParts("311026-007"), { day: "311026", sequence: 7 });
  assert.deepEqual(billNumberParts("  311026-7  "), { day: "311026", sequence: 7 });
  assert.equal(billDayLabel("311026"), "31/10/26");
});

test("anything that is not a bill number is not guessed at", () => {
  for (const value of ["", null, undefined, "INV-7", "311026", "311026-", "311026-0", "31102-007", "abc-001"]) {
    assert.equal(billNumberParts(value), null, `${String(value)} must not parse`);
  }
  assert.equal(billDayLabel("nope"), "");
  // Bills from before migration 031 carry no number at all. They cannot prove anything either way
  // and must not make every later day look like one enormous gap.
  assert.deepEqual(findBillNumberGaps([bill(null), bill(""), bill("311026-001"), bill("311026-002")]), []);
});

test("a hole between two bills that exist is reported", () => {
  const gaps = findBillNumberGaps([bill("311026-001"), bill("311026-002"), bill("311026-004"), bill("311026-005")]);
  assert.equal(gaps.length, 1);
  assert.deepEqual(gaps[0].missing, [3]);
  assert.equal(gaps[0].dayLabel, "31/10/26");
});

test("a cancelled bill is present, not missing", () => {
  // It keeps its number and says who cancelled it. Counting it as a hole would report every honest
  // cancellation as a disappearance, and an alarm that cries wolf stops being heard.
  const gaps = findBillNumberGaps([
    bill("311026-001"),
    bill("311026-002", { sale_status: "CANCELLED", cancelled_by: "7" }),
    bill("311026-003"),
  ]);
  assert.deepEqual(gaps, []);
});

test("the end of the day is not a hole, and neither is a late start", () => {
  // Billing stops somewhere; the highest number of the day is where it stopped.
  assert.deepEqual(findBillNumberGaps([bill("311026-001"), bill("311026-002")]), []);
  // A counter whose first bill of the day is 004 (the first three were rung on another computer)
  // is not missing anything this list can see.
  assert.deepEqual(findBillNumberGaps([bill("311026-004"), bill("311026-005")]), []);
  assert.deepEqual(findBillNumberGaps([bill("311026-009")]), []);
});

test("each day is judged on its own", () => {
  const gaps = findBillNumberGaps([
    bill("301026-001"), bill("301026-003"),
    bill("311026-001"), bill("311026-002"),
    bill("011126-005"), bill("011126-009"),
  ]);
  assert.deepEqual(gaps.map((entry) => entry.day), ["011126", "301026"], "oldest day key first, and only days with holes");
  assert.deepEqual(gaps.find((entry) => entry.day === "301026").missing, [2]);
  assert.deepEqual(gaps.find((entry) => entry.day === "011126").missing, [6, 7, 8]);
});

test("waiting work and missing work are counted apart", () => {
  const summary = summariseOfflineWork([
    bill("311026-001", { sync_status: "synced" }),
    bill("311026-002", { sync_status: "pending", total_amount: 250.5 }),
    bill("311026-004", { sync_status: "failed", total_amount: 99.5 }),
    bill("311026-005", { sync_status: "pending", total_amount: 50, sale_status: "CANCELLED" }),
  ]);
  assert.equal(summary.waiting, 3, "anything not synced or duplicate is still in hand");
  assert.equal(summary.waitingTotal, 400);
  assert.equal(summary.cancelled, 1);
  assert.equal(summary.missingCount, 1, "003 was issued and has no bill against it");
});

test("bills waiting to go up never read as an alarm", () => {
  // They queue by design. If this said the same thing as a missing bill, the real alarm would stop
  // being heard the first week.
  const waiting = summariseOfflineWork([bill("311026-001", { sync_status: "pending" }), bill("311026-002", { sync_status: "pending" })]);
  assert.match(offlineWorkMessage(waiting), /waiting on this computer/);
  assert.match(offlineWorkMessage(waiting), /Nothing is missing/);
  assert.doesNotMatch(offlineWorkMessage(waiting), /unaccounted/);

  const clean = summariseOfflineWork([bill("311026-001"), bill("311026-002")]);
  assert.match(offlineWorkMessage(clean), /no bill number is unaccounted for/);
  assert.equal(offlineWorkMessage(null), "");
});

test("the alarm names the numbers and what they mean, without naming a culprit", () => {
  const summary = summariseOfflineWork([bill("311026-001"), bill("311026-007")]);
  const message = offlineWorkMessage(summary);
  assert.match(message, /5 bill numbers are unaccounted for/);
  assert.match(message, /31\/10\/26: 2, 3, 4, 5 and 1 more/, "long lists are trimmed, not dumped");
  assert.match(message, /A cancelled bill keeps its number/, "says why this is evidence at all");
  assert.match(message, /Ask who was on the counter/, "points at the next step, not at a person");
});

test("the app shows this where an owner looks when the cloud is down", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /summariseOfflineWork/, "the summary must be wired in, not merely written");
  assert.match(app, /offlineWorkMessage/);
});
