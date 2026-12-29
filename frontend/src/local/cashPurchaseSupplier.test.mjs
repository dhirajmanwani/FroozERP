import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CASH_PURCHASE_SUPPLIER_HINT,
  CASH_PURCHASE_SUPPLIER_LABEL,
  cashPurchaseSupplierFor,
  cashPurchaseSupplierLock,
  cashPurchaseSupplierMissingNote,
  cashPurchaseSupplierNote,
  readCashPurchaseSupplierId,
  shouldClearCashPurchaseSupplier,
  shouldFillCashPurchaseSupplier,
} from "./cashPurchaseSupplier.js";

const suppliers = [{ id: 4, supplier_name: "Cash Khareed" }, { id: 7, supplier_name: "Ramesh Fruit Agency" }];

test("a stored setting reads as an id or as nothing at all", () => {
  assert.equal(readCashPurchaseSupplierId(4), 4);
  assert.equal(readCashPurchaseSupplierId("4"), 4);
  assert.equal(readCashPurchaseSupplierId(" 4 "), 4);
  // Every way of saying "no account named" reads the same, so the screen has one empty state.
  assert.equal(readCashPurchaseSupplierId(null), null);
  assert.equal(readCashPurchaseSupplierId(undefined), null);
  assert.equal(readCashPurchaseSupplierId(""), null);
  assert.equal(readCashPurchaseSupplierId(0), null);
  assert.equal(readCashPurchaseSupplierId(-3), null);
  assert.equal(readCashPurchaseSupplierId("none"), null);
});

test("the account is filled in on a cash purchase and never on a credit one", () => {
  assert.equal(cashPurchaseSupplierFor({ mode: "CASH", settingId: 4, suppliers }), 4);
  // "Credit wale ko hath nhi lagana" (28 Dec 2026). A mandi bill belongs to the firm that issued
  // it; filing it under the cash account would move what he owes that firm.
  assert.equal(cashPurchaseSupplierFor({ mode: "CREDIT", settingId: 4, suppliers }), null);
  assert.equal(cashPurchaseSupplierFor({ mode: "", settingId: 4, suppliers }), null);
  // No account named yet: the screen is exactly where it was before this existed.
  assert.equal(cashPurchaseSupplierFor({ mode: "CASH", settingId: null, suppliers }), null);
});

test("an account that is no longer in the list is not filled in", () => {
  // Deactivated or deleted since it was named. Filling the id anyway would address the bill to
  // nobody, and the save would be refused naming a supplier he never chose.
  assert.equal(cashPurchaseSupplierFor({ mode: "CASH", settingId: 99, suppliers }), null);
  assert.equal(cashPurchaseSupplierFor({ mode: "CASH", settingId: 4, suppliers: [] }), null);
  // Ids are compared as numbers on both sides, never one as text against the other as a number.
  assert.equal(cashPurchaseSupplierFor({ mode: "CASH", settingId: "4", suppliers: [{ id: "4" }] }), 4);
});

test("a new cash entry is filed by the rule, a bill already saved is not", () => {
  assert.equal(shouldFillCashPurchaseSupplier({ mode: "CASH" }), true);
  // Owner, 29 Dec 2026, seeing a mandi firm on a cash bill: "cash wale purchase me suppliers k naam
  // kese select kr paa rhe he". The box is locked from here on, so a firm chosen while the entry
  // still read as credit is replaced rather than left under a box he can no longer correct.
  assert.equal(shouldFillCashPurchaseSupplier({ mode: "CASH", editing: false }), true);
  // A bill that already exists keeps the supplier it was saved with: its money sits on that
  // ledger, and an edit opened to fix a quantity must not move it.
  assert.equal(shouldFillCashPurchaseSupplier({ mode: "CASH", editing: true }), false);
  assert.equal(shouldFillCashPurchaseSupplier({ mode: "CREDIT" }), false);
});

test("the box is locked only when there is an account to lock it to", () => {
  assert.deepEqual(cashPurchaseSupplierLock({ mode: "CASH", settingId: 4, suppliers }), { locked: true, supplierId: 4 });
  // A box locked to nothing would stop every cash purchase in the shop, so each of these leaves it
  // open exactly as it was before this existed.
  assert.deepEqual(cashPurchaseSupplierLock({ mode: "CASH", settingId: null, suppliers }), { locked: false, supplierId: null });
  assert.deepEqual(cashPurchaseSupplierLock({ mode: "CASH", settingId: 99, suppliers }), { locked: false, supplierId: null });
  assert.deepEqual(cashPurchaseSupplierLock({ mode: "CREDIT", settingId: 4, suppliers }), { locked: false, supplierId: null });
  assert.deepEqual(cashPurchaseSupplierLock({ mode: "CASH", settingId: 4, suppliers, editing: true }), { locked: false, supplierId: null });
});

test("a cash entry with no account to lock to says which of the two reasons it is", () => {
  const notSet = cashPurchaseSupplierMissingNote({ mode: "CASH", settingId: null, suppliers });
  assert.match(notSet, /No account is named/);
  assert.match(notSet, /Settings, Business Rules/);
  // Named once and gone since: a different sentence, or he goes looking for a setting that is
  // already there.
  const gone = cashPurchaseSupplierMissingNote({ mode: "CASH", settingId: 99, suppliers });
  assert.match(gone, /not in the supplier list any more/);
  assert.notEqual(gone, notSet);
  // Nothing is said where nothing is wrong.
  assert.equal(cashPurchaseSupplierMissingNote({ mode: "CASH", settingId: 4, suppliers }), "");
  assert.equal(cashPurchaseSupplierMissingNote({ mode: "CREDIT", settingId: null, suppliers }), "");
  assert.equal(cashPurchaseSupplierMissingNote({ mode: "CASH", settingId: null, suppliers, editing: true }), "");
});

test("going back to credit takes out the account the screen filled in, and only that", () => {
  assert.equal(shouldClearCashPurchaseSupplier({ mode: "CREDIT", filledByScreen: true }), true);
  // His own choice is never removed.
  assert.equal(shouldClearCashPurchaseSupplier({ mode: "CREDIT", filledByScreen: false }), false);
  assert.equal(shouldClearCashPurchaseSupplier({ mode: "CASH", filledByScreen: true }), false);
});

test("the words say what the setting does and what it leaves alone", () => {
  assert.match(CASH_PURCHASE_SUPPLIER_LABEL, /cash purchases/i);
  assert.match(CASH_PURCHASE_SUPPLIER_HINT, /Credit purchases are not affected/);
  assert.match(CASH_PURCHASE_SUPPLIER_HINT, /cannot be changed/);
  // A name nobody can change has to say where it can be changed.
  assert.match(cashPurchaseSupplierNote("Cash Khareed"), /Cash Khareed/);
  assert.match(cashPurchaseSupplierNote("Cash Khareed"), /Settings, Business Rules/);
  assert.equal(cashPurchaseSupplierNote(""), "", "nothing is said when nothing was filled in");
});

test("the rule is stated once: the screen and the settings box both read this module", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /from "\.\/local\/cashPurchaseSupplier"/);
  // The card's own title is a literal, because the Settings registry test rebuilds the page's
  // sections from `<ModuleCard eyebrow="..." title="...">`. Pinned against the constant here so the
  // two cannot drift into saying different things about the same setting.
  assert.ok(
    app.includes(`<ModuleCard eyebrow="Purchase Settings" title="${CASH_PURCHASE_SUPPLIER_LABEL}"`),
    "the Settings card is titled with what this module calls the setting",
  );
  assert.match(app, /cashPurchaseSupplierFor\(\{/, "Purchase Entry asks this module, not the settings value directly");
  assert.match(app, /shouldFillCashPurchaseSupplier\(\{/);

  // It is filled in from the mode handler, which runs only when the buying mode is answered, and
  // only on the cash branch -- the credit path must not be touched at all (owner, 28 Dec 2026).
  const handler = app.slice(app.indexOf("const choosePurchaseMode = (value) => {"));
  const body = handler.slice(0, handler.indexOf("\n  };") + 5);
  assert.match(body, /if \(!isCashPurchase\(mode\)\) \{[\s\S]*shouldFillCashPurchaseSupplier/);
  assert.match(body, /setPurchaseSupplierId\(String\(cashSupplier\)\)/);
  // The credit branch takes out only an account this screen filled in.
  assert.match(body, /shouldClearCashPurchaseSupplier\(\{ mode, filledByScreen/);

  // The box itself is locked, not merely filled: that is the whole of the 29 Dec ask.
  assert.match(app, /disabled=\{purchaseCashSupplierFilled\}\n?\s*id="purchase-supplier"/);
  assert.match(app, /cashPurchaseSupplierLock\(\{/);
  assert.match(app, /purchaseCashSupplierMissing &&/, "a cash entry with no account to lock to says so");

  // The setting travels with the purchase rules, which Purchase Entry already fetches and an
  // offline device already caches, so no second fetch and no second offline path.
  assert.match(app, /cashPurchaseSupplierId: readCashPurchaseSupplierId\(bundle\.cashPurchaseSupplierId\)/);
  assert.match(app, /cashPurchaseSupplierId: readCashPurchaseSupplierId\(response\.data\?\.cashPurchaseSupplierId\)/);

  // Saving the one key sends the whole payment settings row back, because `PUT /settings/payment`
  // rewrites the row: the sales mandi tax settings beside it must not be reset by this card.
  const card = app.slice(app.indexOf("function CashPurchaseSupplierSection"));
  assert.match(card.slice(0, 4000), /\.\.\.paymentSettings,\s*\n\s*cash_purchase_supplier_id:/);
});
