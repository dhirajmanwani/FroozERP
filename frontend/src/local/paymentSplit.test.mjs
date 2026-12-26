import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  describeSplitPayment,
  emptySplitPayment,
  readSplitPayment,
  splitModeLabel,
  supplierSplitRows,
  SPLIT_PAYMENT_MODES,
} from "./paymentSplit.js";

test("half cash, half online adds up and is saved as two parts", () => {
  const read = readSplitPayment({ split: { CASH: "5000", UPI: "5000" }, total: 10000 });
  assert.equal(read.error, "");
  assert.deepEqual(read.rows, [{ mode: "CASH", amount: 5000 }, { mode: "UPI", amount: 5000 }]);
  assert.equal(describeSplitPayment(read.rows), "₹5000.00 Cash + ₹5000.00 UPI");
});

test("three ways is a split too, and the boxes keep their order", () => {
  const read = readSplitPayment({ split: { CASH: "1000", UPI: "500", CHEQUE: "250" }, total: 1750 });
  assert.equal(read.error, "");
  assert.deepEqual(read.rows.map((row) => row.mode), ["CASH", "UPI", "CHEQUE"]);
});

test("a short split is refused, and says how much is still to be put in", () => {
  const read = readSplitPayment({ split: { CASH: "4000", UPI: "5000" }, total: 10000 });
  assert.deepEqual(read.rows, []);
  assert.match(read.error, /₹9000\.00/);
  assert.match(read.error, /₹1000\.00 is still to be put/);
});

test("a split that comes to more than the payment is refused with the difference", () => {
  const read = readSplitPayment({ split: { CASH: "6000", UPI: "5000" }, total: 10000 });
  assert.deepEqual(read.rows, []);
  assert.match(read.error, /₹1000\.00 more/);
});

test("one box filled is not a split, and the refusal names the mode to pick instead", () => {
  const read = readSplitPayment({ split: { ...emptySplitPayment(), UPI: "10000" }, total: 10000 });
  assert.equal(read.errorMode, "UPI");
  assert.match(read.error, /Choose UPI as the mode/);
});

test("no box filled asks for two, and an empty payment asks for the amount first", () => {
  assert.match(readSplitPayment({ split: emptySplitPayment(), total: 10000 }).error, /at least two/);
  assert.match(readSplitPayment({ split: { CASH: "5000", UPI: "5000" }, total: 0 }).error, /Enter the amount being paid/);
  assert.match(readSplitPayment({ split: { CASH: "5000", UPI: "5000" } }).error, /Enter the amount being paid/);
});

test("an unreadable box is an error naming that box, never a silent zero", () => {
  const read = readSplitPayment({ split: { CASH: "paanch hazaar", UPI: "5000" }, total: 10000 });
  assert.equal(read.errorMode, "CASH");
  assert.match(read.error, /proper amount in Cash/);
  assert.equal(readSplitPayment({ split: { CASH: "-100", UPI: "5000" }, total: 4900 }).errorMode, "CASH");
});

test("paise add up: 3333.33 + 3333.33 + 3333.34 clears 10000", () => {
  const read = readSplitPayment({ split: { CASH: "3333.33", UPI: "3333.33", CHEQUE: "3333.34" }, total: 10000 });
  assert.equal(read.error, "");
  assert.equal(read.rows.length, 3);
  // A paisa out is money, so it is refused rather than rounded away.
  assert.match(readSplitPayment({ split: { CASH: "3333.33", UPI: "3333.33", CHEQUE: "3333.33" }, total: 10000 }).error, /₹0\.01/);
});

test("the boxes to draw are the four supplier modes, with what is typed in them", () => {
  assert.deepEqual(SPLIT_PAYMENT_MODES, ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"]);
  assert.deepEqual(supplierSplitRows({ CASH: "500" }), [
    { mode: "CASH", label: "Cash", value: "500" },
    { mode: "UPI", label: "UPI", value: "" },
    { mode: "BANK_TRANSFER", label: "Bank Transfer", value: "" },
    { mode: "CHEQUE", label: "Cheque", value: "" },
  ]);
  assert.equal(splitModeLabel("BANK_TRANSFER"), "Bank Transfer");
});

test("the backend mirror carries the same rules", () => {
  const mirror = readFileSync(new URL("../../../backend/paymentSplit.js", import.meta.url), "utf8");
  assert.match(mirror, /readSplitPayment/);
  assert.match(mirror, /Fill in at least two of the boxes/);
  assert.match(mirror, /is still to be put in a box/);
  assert.match(mirror, /\["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"\]/);
});

test("Accounts → Pay supplier is wired to the split", () => {
  const source = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /readSplitPayment/);
  assert.match(source, /payment_splits/);
  assert.match(source, /Part cash, part online…/);
  // Never offered where it cannot be saved: a receipt, a whole day's bills, or an edit.
  assert.match(source, /const splitOffered = isSupplierPayment/);
  assert.match(source, /&& !dayChoice\n\s+&& !editingPaymentKey\n\s+&& !linkedPaymentEdit;/);
  // Leaving the split behind must clear both the boxes and the mode, or the next payment carries it.
  assert.match(source, /payment_mode: current\.payment_mode === "SPLIT" \? "CASH" : current\.payment_mode/);
});
