import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  NEW_SUPPLIER_CHOICE,
  SUPPLIER_NAME_MAX_LENGTH,
  canNameNewSupplier,
  newSupplierNotice,
  resolvePurchaseSupplier,
  suppliersCreatedByReplay,
} from "./offlineSupplier.js";

const suppliers = [{ id: "4", supplier_name: "Ramesh Traders" }, { id: "9", supplier_name: "Mandi Fruits" }];
const newSupplier = (typedName, extra = {}) =>
  resolvePurchaseSupplier({ choice: NEW_SUPPLIER_CHOICE, typedName, offline: true, suppliers, ...extra });

test("a chosen supplier carries its id, and its name for the record", () => {
  assert.deepEqual(
    resolvePurchaseSupplier({ choice: "4", suppliers }),
    { supplierId: "4", supplierName: "Ramesh Traders", error: "" },
  );
  assert.equal(resolvePurchaseSupplier({ choice: "", suppliers }).error, "Choose the supplier.");
});

test("a new name is carried as a name, never as an invented id", () => {
  // Sending both would give the cloud two answers to one question and let it pick the wrong one.
  const resolved = newSupplier("  Krishna Fruit Co  ");
  assert.equal(resolved.supplierName, "Krishna Fruit Co", "trimmed");
  assert.equal(resolved.supplierId, "", "no made-up id travels with the name");
  assert.equal(resolved.error, "");
});

test("a name this device already knows uses that account instead", () => {
  // Otherwise the cloud is asked to decide about a supplier the counter could already see, which is
  // how a shop ends up with two ledgers for one firm.
  for (const typed of ["Ramesh Traders", "ramesh traders", "  RAMESH TRADERS "]) {
    const resolved = newSupplier(typed);
    assert.equal(resolved.supplierId, "4", `${typed} must match the known supplier`);
    assert.equal(resolved.supplierName, "Ramesh Traders", "the stored spelling wins over the typed one");
  }
});

test("an empty or overlong name is refused in words", () => {
  for (const typed of ["", "   ", null, undefined]) {
    assert.equal(newSupplier(typed).error, "Type the new supplier's name.");
  }
  const tooLong = newSupplier("x".repeat(SUPPLIER_NAME_MAX_LENGTH + 1));
  assert.match(tooLong.error, /at most 160 characters/);
  assert.equal(tooLong.supplierName, "", "nothing is carried from a refused name");
  assert.equal(newSupplier("x".repeat(SUPPLIER_NAME_MAX_LENGTH)).error, "", "the limit itself is allowed");
});

test("typing a new supplier is only for a counter that cannot reach the cloud", () => {
  assert.equal(canNameNewSupplier({ offline: true }), true);
  assert.equal(canNameNewSupplier({ offline: false }), false);
  assert.equal(canNameNewSupplier(), false);
  const online = newSupplier("Krishna Fruit Co", { offline: false });
  assert.match(online.error, /Add the supplier in Accounts/);
  assert.equal(online.supplierName, "", "with the cloud up, a bare name is not saved as a supplier");
});

test("the purchase screen offers this, and only while offline", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /NEW_SUPPLIER_CHOICE/, "the option must be wired in, not merely written");
  assert.match(app, /resolvePurchaseSupplier\(/);
  assert.match(app, /canNameNewSupplier\(/, "the option is hidden while the cloud is reachable");
});

test("only suppliers this reply actually created are reported", () => {
  const acks = [
    { result_payload: { supplier: { id: "51", name: "Krishna Fruit Co", created: true } } },
    { result_payload: { supplier: { id: "4", name: "Ramesh Traders", created: false } } },
    { result_payload: { supplier: { id: "51", name: "Krishna Fruit Co", created: true } } },
    { result_payload: {} },
    {},
    null,
  ];
  const created = suppliersCreatedByReplay(acks);
  // Deduplicated: a day's queue can hold several bills from the same new supplier, and the owner
  // needs to be told about the supplier, not about each bill.
  assert.deepEqual(created, [{ id: "51", name: "Krishna Fruit Co" }]);
  assert.deepEqual(suppliersCreatedByReplay([]), []);
  assert.deepEqual(suppliersCreatedByReplay(), []);
  assert.deepEqual(suppliersCreatedByReplay(null), []);
});

test("the notice names them and says what to check", () => {
  const one = newSupplierNotice([{ id: "51", name: "Krishna Fruit Co" }]);
  assert.match(one, /A new supplier account was created/);
  assert.match(one, /Krishna Fruit Co/);
  assert.match(one, /while the internet was down/);
  assert.match(one, /slightly different spelling/, "the risk it exists to catch");
  assert.match(one, /mobile number/, "and the account is still only a name");

  const many = newSupplierNotice([{ name: "A" }, { name: "B" }, { name: "C" }, { name: "D" }]);
  assert.match(many, /4 new supplier accounts were created/);
  assert.match(many, /A, B, C and 1 more/, "long lists are trimmed, not dumped");
  assert.equal(newSupplierNotice([]), "");
  assert.equal(newSupplierNotice(), "");
});

test("the sync result carries them, and the app says so once", () => {
  const service = fs.readFileSync(new URL("./syncService.js", import.meta.url), "utf8");
  assert.match(service, /createdSuppliers: suppliersCreatedByReplay\(result\.purchaseAcknowledgements\)/);
  const cycle = fs.readFileSync(new URL("./syncPushCycle.js", import.meta.url), "utf8");
  assert.match(cycle, /purchaseAcknowledgements: createdSupplierAcks/);
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // Said from `applyCanonicalIdentityFromSync`, which every sync result passes through, so the
  // timer, Sync Now and Retry Failed all report it and none of them reports it twice.
  assert.match(app, /announceSuppliersCreatedOffline\(status\);/);
  assert.match(app, /dedupeKey: `offline-supplier-created-/);
});
