import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  CONTRA_TYPES,
  contraDraftRefusal,
  contraRows,
  contraSavePayload,
  contraTotals,
  contraTypeLabel,
} from "./contraEntryView.js";

const draft = { contra_type: "CASH_TO_BANK", amount: "5000", contra_date: "2026-12-22" };

test("a complete entry is accepted; each missing piece is named", () => {
  assert.equal(contraDraftRefusal(draft), null);
  assert.match(contraDraftRefusal({ ...draft, contra_type: "" }).message, /into the bank or came out/);
  assert.equal(contraDraftRefusal({ ...draft, amount: "" }).field, "contra-amount");
  assert.equal(contraDraftRefusal({ ...draft, amount: "0" }).field, "contra-amount");
  assert.equal(contraDraftRefusal({ ...draft, amount: "-5" }).field, "contra-amount");
  assert.equal(contraDraftRefusal({ ...draft, contra_date: "22/12/2026" }).field, "contra-date");
  assert.equal(CONTRA_TYPES.length, 2);
});

test("the two directions are named in the shop's own words", () => {
  assert.equal(contraTypeLabel("CASH_TO_BANK"), "Cash deposited in bank");
  assert.equal(contraTypeLabel("BANK_TO_CASH"), "Cash taken out of bank");
  assert.equal(contraTypeLabel("SOMETHING_ELSE"), "SOMETHING_ELSE", "an unknown direction is shown, never guessed");
});

test("the rows and the totals read the direction, not the sign", () => {
  const entries = [
    { id: 2, contra_date: "2026-12-22T00:00:00Z", contra_type: "CASH_TO_BANK", amount: "5000.00", bank_account: "HDFC", reference_number: "DEP-1" },
    { id: 1, contra_date: "2026-12-21", contra_type: "BANK_TO_CASH", amount: "1500.50" },
  ];
  const rows = contraRows(entries);
  assert.equal(rows[0].date, "2026-12-22");
  assert.equal(rows[0].toBank, true);
  assert.equal(rows[0].bankAccount, "HDFC");
  assert.equal(rows[1].toBank, false);
  assert.equal(rows[1].bankAccount, "Bank", "a row with no bank named still says something");
  const totals = contraTotals(entries);
  assert.deepEqual(totals, { toBank: 5000, toCash: 1500.5, net: 3499.5, count: 2 });
});

test("a failed load has no totals, never ₹0.00 moved", () => {
  assert.equal(contraTotals([], { failed: true }), null);
  assert.equal(contraTotals(null), null);
  assert.deepEqual(contraTotals([]), { toBank: 0, toCash: 0, net: 0, count: 0 });
});

test("the payload is what the server's route reads", () => {
  assert.deepEqual(contraSavePayload({ ...draft, bank_account: "  ", reference_number: " DEP-9 ", remarks: "" }), {
    contra_date: "2026-12-22",
    contra_type: "CASH_TO_BANK",
    amount: 5000,
    bank_account: "Bank",
    reference_number: "DEP-9",
    remarks: "",
  });
});

test("Cash & Bank hosts the transfer card and calls the route that posts to the books", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /function CashBankTransferCard\(/);
  assert.match(app, /<CashBankTransferCard/);
  assert.match(app, /\/contra-entries/, "the existing route, which already posts the journal entry");
  assert.match(app, /contraDraftRefusal\(/);
});
