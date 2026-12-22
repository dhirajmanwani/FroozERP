import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  LOCAL_BILL_COPY_NOTE,
  LOCAL_SALES_HISTORY_NOTE,
  billOpenFailureMessage,
  cloudWasUnreachable,
  isLocalBillId,
  shouldFallBackToLocalSalesHistory,
  shouldFallBackToThisComputer,
  shouldReadBillFromThisComputer,
} from "./offlineBillAccess.js";

test("a bill made at this counter is read from this computer, whatever the mode", () => {
  assert.equal(shouldReadBillFromThisComputer({ tauriRuntime: true, saleId: "invoice-abc" }), true);
  assert.equal(shouldReadBillFromThisComputer({ tauriRuntime: true, saleId: "pos-invoice-7" }), true);
  assert.equal(shouldReadBillFromThisComputer({ tauriRuntime: true, offlineMode: true, saleId: "492" }), true);
  assert.equal(shouldReadBillFromThisComputer({ tauriRuntime: true, saleId: "492" }), false, "a cloud bill in Auto mode still asks the server first");
  assert.equal(shouldReadBillFromThisComputer({ tauriRuntime: false, offlineMode: true, saleId: "invoice-abc" }), false, "the browser has no SQLite");
  assert.equal(isLocalBillId("492"), false);
});

test("a server that never answered is unreachable; a server that refused is not", () => {
  assert.equal(cloudWasUnreachable({ message: "Network Error" }), true);
  assert.equal(cloudWasUnreachable({ code: "ECONNABORTED" }), true);
  assert.equal(cloudWasUnreachable({ response: { status: 502 } }), true);
  assert.equal(cloudWasUnreachable({ response: { status: 500 } }), true);
  assert.equal(cloudWasUnreachable({ response: { status: 404 } }), false, "the cloud answered: this bill is not there");
  assert.equal(cloudWasUnreachable({ response: { status: 403 } }), false, "a refusal is never dressed up as offline");
  assert.equal(cloudWasUnreachable(null), false);
});

test("the fallback to this computer is desktop-only", () => {
  assert.equal(shouldFallBackToThisComputer({ tauriRuntime: true, error: { message: "Network Error" } }), true);
  assert.equal(shouldFallBackToThisComputer({ tauriRuntime: false, error: { message: "Network Error" } }), false);
  assert.equal(shouldFallBackToThisComputer({ tauriRuntime: true, error: { response: { status: 403 } } }), false);
});

test("when both fail the person is told both, the server's word first", () => {
  assert.equal(
    billOpenFailureMessage({ cloudMessage: "The server could not be reached." }),
    "The server could not be reached.",
  );
  assert.match(
    billOpenFailureMessage({ cloudMessage: "The server could not be reached.", localMessage: "Local invoice not found" }),
    /The server could not be reached\. This computer's own copy could not be read either: Local invoice not found/,
  );
  assert.match(billOpenFailureMessage({}), /could not be loaded/);
});

test("Sales History falls back only when the report load reached nothing", () => {
  assert.equal(shouldFallBackToLocalSalesHistory({ tauriRuntime: true, summaryFailure: { error: { message: "Network Error" } } }), true);
  assert.equal(shouldFallBackToLocalSalesHistory({ tauriRuntime: true, summaryFailure: { error: { response: { status: 403 } } } }), false);
  assert.equal(shouldFallBackToLocalSalesHistory({ tauriRuntime: true, summaryFailure: null }), false, "a load that worked is not replaced");
  assert.equal(shouldFallBackToLocalSalesHistory({ tauriRuntime: false, summaryFailure: { error: {} } }), false);
});

test("both notes say plainly that viewing and printing work and changing does not", () => {
  for (const note of [LOCAL_BILL_COPY_NOTE, LOCAL_SALES_HISTORY_NOTE]) {
    assert.match(note, /print/i);
    assert.match(note, /Editing and cancelling need the internet/);
  }
});

test("App.jsx uses this computer's copy for viewing and printing, and never for editing", () => {
  const source = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /shouldFallBackToThisComputer\(/, "loadInvoice falls back to this computer");
  assert.match(source, /billOpenFailureMessage\(/, "and says both failures when neither worked");
  assert.match(source, /LOCAL_BILL_COPY_NOTE/, "the bill window says where the copy came from");
  assert.match(source, /shouldFallBackToLocalSalesHistory\(/, "Sales History falls back too");
  // The bill window's Edit and Cancel are withheld on a copy read from this computer.
  assert.match(source, /canEdit=\{canEditSales[^}]*&& !selectedInvoiceLocalNote/, "Edit Bill is withheld on a local copy");
  assert.match(source, /canCancel=\{canCancelSales[^}]*&& !selectedInvoiceLocalNote/, "Cancel Bill is withheld on a local copy");
});
