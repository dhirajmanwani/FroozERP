import test from "node:test";
import assert from "node:assert/strict";

import { readArguments, summariseBills } from "../../../scripts/inspect-local-db.mjs";

// `--bills` exists because on 18 Dec 2026 the Dashboard's "Today's Sales" read higher than the
// same day in Sales History. The Dashboard counts this computer's own `local_pos_invoices` rows;
// Sales History counts the cloud's. Which rows the laptop holds that the cloud does not was the
// question nobody could answer, and these two helpers are the answer.

test("a date may be given to --bills, and a bad one is refused rather than read as today", () => {
  assert.deepEqual(readArguments(["--bills"]), { file: "", bills: true, billsDate: "" });
  assert.deepEqual(readArguments(["--bills", "2026-12-18"]), { file: "", bills: true, billsDate: "2026-12-18" });
  assert.equal(readArguments(["--bills", "18/12/2026"]).error.includes("YYYY-MM-DD"), true);
  assert.equal(readArguments(["--bills", "2026-13-45"]).error.includes("YYYY-MM-DD"), true, "the shape of a date is not a date");
  assert.equal(readArguments(["--bills", "yesterday"]).billsDate, "", "a word is not a date attempt; it is taken as a path");
});

test("a database path still works, before or after --bills", () => {
  assert.equal(readArguments(["D:\\db.sqlite3"]).file, "D:\\db.sqlite3");
  assert.equal(readArguments(["D:\\db.sqlite3", "--bills"]).file, "D:\\db.sqlite3");
  assert.equal(readArguments(["--bills", "D:\\db.sqlite3"]).file, "D:\\db.sqlite3");
  assert.equal(readArguments(["--bills", "D:\\db.sqlite3"]).billsDate, "", "a path is not a date");
});

test("a bill held twice under different ids is named, with how many rows are too many", () => {
  const summary = summariseBills([
    { id: "inv-own", server_sale_id: "9", status: "COMPLETED" },
    { id: "cloud-sale-9", server_sale_id: "9", status: "COMPLETED" },
    { id: "inv-other", server_sale_id: "11", status: "COMPLETED" },
  ]);
  assert.equal(summary.live, 3);
  assert.equal(summary.twins.length, 1);
  assert.equal(summary.twins[0][0], "9");
  assert.deepEqual(summary.twins[0][1].map((row) => row.id), ["inv-own", "cloud-sale-9"]);
  assert.equal(summary.extraRows, 1, "two rows for one cloud bill is one row too many");
});

test("a row the cloud never acknowledged is its own finding, not a twin", () => {
  const summary = summariseBills([
    { id: "inv-a", server_sale_id: null, status: "COMPLETED" },
    { id: "inv-b", server_sale_id: "  ", status: "COMPLETED" },
    { id: "inv-c", server_sale_id: "12", status: "COMPLETED" },
  ]);
  assert.deepEqual(summary.unacknowledged.map((row) => row.id), ["inv-a", "inv-b"]);
  assert.equal(summary.twins.length, 0, "rows with no cloud id are not twins of each other");
  assert.equal(summary.extraRows, 0);
});

// No total on either side counts a cancelled bill, so one must never be read as a row too many.
test("a cancelled row is counted apart and never makes a twin", () => {
  const summary = summariseBills([
    { id: "inv-own", server_sale_id: "9", status: "COMPLETED" },
    { id: "inv-gone", server_sale_id: "9", status: "CANCELLED" },
  ]);
  assert.equal(summary.total, 2);
  assert.equal(summary.live, 1);
  assert.equal(summary.cancelled, 1);
  assert.equal(summary.twins.length, 0);
  assert.equal(summary.extraRows, 0);
});

test("a clean day reports nothing to answer for", () => {
  const summary = summariseBills([
    { id: "inv-a", server_sale_id: "1", status: "COMPLETED" },
    { id: "inv-b", server_sale_id: "2", status: "EDITED" },
  ]);
  assert.equal(summary.twins.length, 0);
  assert.equal(summary.unacknowledged.length, 0);
  assert.equal(summary.live, 2, "an edited bill still stands and is still counted");
});
