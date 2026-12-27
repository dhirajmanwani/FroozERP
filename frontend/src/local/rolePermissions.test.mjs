import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  OWNER_ONLY_VIEWS,
  accountMasterTypeOptions,
  accountPaymentShortcut,
  accountTabsFor,
  allowedPaymentAction,
  branchesScreenPlan,
  mayReadReports,
  canEditAccountRow,
  canManagePendingPurchaseBills,
  defaultAccountMasterType,
  resolveAccountPermissions,
  resolveModuleAccess,
  roleGrants,
} from "./rolePermissions.js";

const modulePermissionMap = {
  dashboard: "dashboard", products: "inventory", purchase: "purchases", "pending-bills": "billing",
  accounts: "supplier_accounts", sales: "billing", reports: "reports", settings: "settings",
};
const defaults = {
  Owner: { all: true },
  Admin: { all: true },
  Cashier: { sales: true, accounts: true },
  "Purchase Manager": { purchase: true, "pending-bills": true, accounts: true, reports: true },
};
const access = (role, view, permissions = null) => resolveModuleAccess({
  view, role, permissions, defaultPermissions: defaults[role] || {}, modulePermissionMap,
});

test("a stored false wins over a built-in default: unticking a screen hides it", () => {
  assert.equal(access("Cashier", "sales", { billing: false }), false, "Cashier's default `sales: true` used to win");
  assert.equal(access("Admin", "purchase", { purchases: false }), false, "Admin's `all: true` used to win");
  assert.equal(access("Admin", "purchase", { purchases: true }), true);
});

test("a key the stored map leaves undefined falls back to the built-in default", () => {
  assert.equal(access("Cashier", "sales", {}), true);
  assert.equal(access("Cashier", "sales", null), true);
  assert.equal(access("Inventory Manager", "sales", {}), false);
  assert.equal(access("Admin", "distribution", { purchases: true }), true, "no key: Admin's all");
});

test("Owner sees everything; All Shops is Owner only", () => {
  assert.equal(access("Owner", "settings", { settings: false }), true);
  for (const view of OWNER_ONLY_VIEWS) {
    assert.equal(access("Owner", view), true);
    assert.equal(access("Admin", view), false, `${view} is refused for Admin by the server`);
  }
});

test("Branches & Counters: Owner gets everything, Admin only the screen lock and no scope read", () => {
  assert.equal(access("Owner", "branches"), true);
  assert.equal(access("Admin", "branches"), true, "Admin resets a forgotten counter exit code here");
  assert.equal(access("Cashier", "branches"), false);
  const owner = branchesScreenPlan("Owner");
  assert.equal(owner.readsScope, true);
  assert.equal(owner.showsSection("branches/shops"), true);
  const admin = branchesScreenPlan("Admin");
  assert.equal(admin.readsScope, false, "the scope read is Owner-only on the server; asking just gets a 403");
  assert.equal(admin.showsSection("branches/screen-lock"), true);
  for (const section of ["branches/shops", "branches/counters", "branches/staff", "branches/computers", "branches/activation-licences"]) {
    assert.equal(admin.showsSection(section), false, section);
  }
  assert.equal(branchesScreenPlan("Cashier").open, false);
});

test("dashboard: stored key decides, else Admin only", () => {
  assert.equal(access("Cashier", "dashboard", { dashboard: true }), true);
  assert.equal(access("Admin", "dashboard", { dashboard: false }), false);
  assert.equal(access("Admin", "dashboard", {}), true);
  assert.equal(access("Cashier", "dashboard", {}), false);
});

test("Accounts opens on any money key; Pending Bills on billing or purchases", () => {
  assert.equal(access("Cashier", "accounts", { customer_payments: true, supplier_payments: false, supplier_accounts: false }), true);
  assert.equal(access("Cashier", "accounts", { customer_payments: false, supplier_payments: false, supplier_accounts: false }), false);
  // The seeded Purchase Manager row has billing:false and purchases:true; Pending Bills stays open.
  assert.equal(access("Purchase Manager", "pending-bills", { billing: false, purchases: true }), true);
  assert.equal(access("Purchase Manager", "pending-bills", { billing: false, purchases: false }), false);
});

test("roleGrants mirrors the server's getPermissionUser", () => {
  assert.equal(roleGrants({ role: "Owner", permissions: { customer_payments: false }, key: "customer_payments" }), true);
  assert.equal(roleGrants({ role: "Cashier", permissions: { customer_payments: true }, key: "customer_payments" }), true);
  assert.equal(roleGrants({ role: "Admin", permissions: { customer_payments: false }, key: "customer_payments" }), false);
  assert.equal(roleGrants({ role: "Admin", permissions: {}, key: "customer_accounts" }), true, "undefined key: default roles");
  assert.equal(roleGrants({ role: "Cashier", permissions: {}, key: "customer_payments" }), false);
});

test("payment and account permissions come from the map, not the role name", () => {
  const cashierWithoutPayments = resolveAccountPermissions({ role: "Cashier", permissions: { customer_payments: false } });
  assert.equal(cashierWithoutPayments.customerPayments, false);
  const storeKeeper = resolveAccountPermissions({ role: "Store Keeper", permissions: { supplier_payments: true } });
  assert.equal(storeKeeper.supplierPayments, true, "a custom role granted the key may pay suppliers");
});

test("pending purchase bills are managed by Owner and Admin only", () => {
  assert.equal(canManagePendingPurchaseBills("Owner"), true);
  assert.equal(canManagePendingPurchaseBills("admin"), true);
  assert.equal(canManagePendingPurchaseBills("Purchase Manager"), false);
});

test("Account Master without customer_accounts starts on Supplier and cannot edit customers", () => {
  const types = [["CUSTOMER", "Customer"], ["SUPPLIER", "Supplier"], ["STAFF", "Staff"]];
  const supplierOnly = { customerAccounts: false, supplierAccounts: true };
  assert.deepEqual(accountMasterTypeOptions(types, supplierOnly).map(([value]) => value), ["SUPPLIER", "STAFF"]);
  assert.equal(defaultAccountMasterType(types, supplierOnly), "SUPPLIER");
  assert.equal(defaultAccountMasterType(types, { customerAccounts: true, supplierAccounts: true }), "CUSTOMER");
  assert.equal(canEditAccountRow({ account_type: "CUSTOMER" }, supplierOnly), false);
  assert.equal(canEditAccountRow({ account_type: "SUPPLIER" }, supplierOnly), true);
  assert.equal(canEditAccountRow({ account_type: "SUPPLIER", system_account: true }, supplierOnly), false);
});

test("Report Center data is not asked for without the Reports permission", () => {
  assert.equal(mayReadReports({ role: "Owner", permissions: { reports: false } }), true);
  assert.equal(mayReadReports({ role: "Admin", permissions: { reports: false } }), true, "the server allows Admin always");
  assert.equal(mayReadReports({ role: "Cashier", permissions: { reports: false } }), false);
  assert.equal(mayReadReports({ role: "Cashier", permissions: {} }), false);
  assert.equal(mayReadReports({ role: "Purchase Manager", permissions: { reports: true } }), true);
  assert.equal(mayReadReports({ role: "Cashier", permissions: undefined }), true, "map not loaded yet: ask, the server decides");
});

test("a held payment action the role may not use moves to the first one it may", () => {
  const both = { customerPayments: true, supplierPayments: true };
  assert.equal(allowedPaymentAction("PAY_SUPPLIER", both), "PAY_SUPPLIER");
  assert.equal(allowedPaymentAction("RECEIVE_CUSTOMER", { customerPayments: false, supplierPayments: true }), "PAY_SUPPLIER");
  assert.equal(allowedPaymentAction("PAY_SUPPLIER", { customerPayments: true, supplierPayments: false }), "RECEIVE_CUSTOMER");
  assert.equal(allowedPaymentAction("", { supplierPayments: true }), "PAY_SUPPLIER");
  assert.equal(allowedPaymentAction("RECEIVE_CUSTOMER", {}), null, "nothing allowed: no action is invented");
  assert.equal(allowedPaymentAction("RECEIVE_CUSTOMER", { customerPayments: "true" }), null, "only a real grant counts");

  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const at = app.indexOf("const next = allowedPaymentAction(payment.payment_action");
  assert.ok(at > 0);
  const effect = app.slice(app.lastIndexOf("useEffect(() => {", at), app.indexOf("]);", at) + 3);
  assert.match(effect, /if \(next && next !== payment\.payment_action\)/);
  assert.match(effect, /\[canUseCustomerPayments, canUseSupplierPayments, payment\.payment_action\]/);
});

test("Sale Rate Update, PEP Menu and PEP Pack open for Owner and Admin only, whatever the map says", () => {
  const map = { ...modulePermissionMap, "sale-rates": "discounts", discounts: "discounts" };
  const open = (role, view, permissions) => resolveModuleAccess({ view, role, permissions, defaultPermissions: defaults[role] || {}, modulePermissionMap: map });
  for (const view of ["sale-rates", "combos", "frooz-pack"]) {
    assert.equal(open("Cashier", view, { discounts: true }), false, `${view}: Discounts used to open a blank screen on Alt+4`);
    assert.equal(open("Purchase Manager", view, { discounts: true, all: true }), false);
    assert.equal(open("Admin", view, {}), true);
    assert.equal(open("Owner", view, { discounts: false }), true);
  }
  assert.equal(open("Cashier", "discounts", { discounts: true }), true, "the Discounts list itself still follows the key");
});

test("Expenses follows the server's `expenses` key, falling back to `reports` only when the map has no `expenses`", () => {
  const map = { ...modulePermissionMap, expenses: "expenses" };
  const open = (role, permissions) => resolveModuleAccess({ view: "expenses", role, permissions, defaultPermissions: defaults[role] || {}, modulePermissionMap: map });
  assert.equal(open("Purchase Manager", { reports: true, expenses: false }), false, "unticking Expenses hides it even with Reports");
  assert.equal(open("Purchase Manager", { reports: false, expenses: true }), true, "ticking Expenses opens it without Reports");
  assert.equal(open("Inventory Manager", { reports: true }), true, "a map the expenses migration has not reached keeps today's screen");
  assert.equal(open("Inventory Manager", { reports: false }), false);
  assert.equal(open("Admin", {}), true);
  assert.equal(open("Cashier", {}), false);
});

test("Accounts tabs follow the account authorities, not role names (BO-13)", () => {
  const ids = (plan) => plan.tabs.map(([id]) => id);
  const custom = accountTabsFor(resolveAccountPermissions({ role: "Delivery Lead", permissions: { supplier_accounts: true } }));
  assert.deepEqual(ids(custom), ["master", "ledger", "payments", "outstanding"], "a custom role given Supplier Accounts gets Account Master");
  assert.equal(custom.initial, "master");
  const pm = accountTabsFor(resolveAccountPermissions({ role: "Purchase Manager", permissions: { supplier_accounts: false, customer_accounts: false } }));
  assert.deepEqual(ids(pm), ["ledger", "payments"], "no Master tab with an empty Account Type list");
  assert.equal(pm.initial, "payments");
  assert.deepEqual(ids(accountTabsFor(resolveAccountPermissions({ role: "Owner" }))), ["master", "ledger", "payments", "outstanding"]);
  assert.deepEqual(ids(accountTabsFor()), ["ledger", "payments"]);
});

test("a Cashier never opens Pending Bills, even holding billing and customer payments", () => {
  // The seeded Cashier row: billing and customer_payments true, purchases false.
  assert.equal(access("Cashier", "pending-bills", { billing: true, customer_payments: true, purchases: false }), false);
  assert.equal(access("Cashier", "pending-bills", { billing: true, purchases: true }), false);
  assert.equal(access("Cashier", "pending-bills", {}), false);
  // Customer payments still reach a Cashier through Accounts.
  assert.equal(access("Cashier", "accounts", { customer_payments: true }), true);
  // Other roles keep their keys.
  assert.equal(access("Purchase Manager", "pending-bills", { purchases: true }), true);
  assert.equal(access("Admin", "pending-bills", { billing: true }), true);
  assert.equal(access("Owner", "pending-bills", {}), true);
});

test("App's built-in Cashier defaults no longer list Pending Bills", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /Cashier: \{ sales: true, accounts: true \},/);
  assert.match(app, /Cashier: \["sales", "accounts"\],/);
});

test("an account's row offers Pay or Receive for exactly what is owed, when the role may", () => {
  const both = { customerPayments: true, supplierPayments: true };
  assert.deepEqual(accountPaymentShortcut({ account_type: "SUPPLIER", payable_balance: 1020 }, both), { action: "PAY_SUPPLIER", label: "Pay", amount: "1020.00" });
  assert.deepEqual(accountPaymentShortcut({ account_type: "TRANSPORT_VENDOR", payable_balance: "20.004" }, both), { action: "PAY_SUPPLIER", label: "Pay", amount: "20.00" });
  assert.deepEqual(accountPaymentShortcut({ account_type: "CUSTOMER", receivable_balance: 400 }, both), { action: "RECEIVE_CUSTOMER", label: "Receive", amount: "400.00" });
  assert.equal(accountPaymentShortcut({ account_type: "SUPPLIER", payable_balance: 0 }, both), null, "nothing owed");
  assert.equal(accountPaymentShortcut({ account_type: "SUPPLIER", payable_balance: -50 }, both), null, "an advance is not owed");
  assert.equal(accountPaymentShortcut({ account_type: "SUPPLIER", payable_balance: 100 }, { customerPayments: true }), null, "the role may not pay suppliers");
  assert.equal(accountPaymentShortcut({ account_type: "SUPPLIER", payable_balance: 100, active: false }, both), null);
  assert.equal(accountPaymentShortcut({ account_type: "EXPENSE", payable_balance: 100 }, both), null);
});

test("Account Master and Outstanding rows carry the Pay / Receive button", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.equal((app.match(/\{accountPaymentButton\(account\)\}/g) || []).length, 2);
  assert.match(app, /setTab\("payments"\);\n\s+focusField\("payment-amount"\);/);
});

test("stock_arrival: Purchase Entry opens for an arrival only, priced from the product", async () => {
  const { purchaseEntryPlan, resolveModuleAccess, missingArrivalRateMessage } = await import("./rolePermissions.js");
  const cashier = { billing: true, purchases: false, stock_arrival: true };
  assert.deepEqual(purchaseEntryPlan({ role: "Cashier", permissions: cashier }), { arrivalOnly: true, saleRateFromProduct: true });
  assert.equal(resolveModuleAccess({ view: "purchase", role: "Cashier", permissions: cashier }), true);

  // A Cashier without the key does not get the screen; no role holds it by default.
  assert.equal(resolveModuleAccess({ view: "purchase", role: "Cashier", permissions: { billing: true, purchases: false } }), false);
  assert.equal(purchaseEntryPlan({ role: "Cashier", permissions: { purchases: false } }).arrivalOnly, false);

  // Owner and Admin keep the full screen and set rates, whatever the stored row says.
  assert.deepEqual(purchaseEntryPlan({ role: "Owner", permissions: {} }), { arrivalOnly: false, saleRateFromProduct: false });
  assert.deepEqual(purchaseEntryPlan({ role: "Admin", permissions: { purchases: false, stock_arrival: true } }), { arrivalOnly: false, saleRateFromProduct: false });

  // A Purchase Manager records full purchases; an arrival it records sells at the current rate.
  assert.deepEqual(purchaseEntryPlan({ role: "Purchase Manager", permissions: { purchases: true } }), { arrivalOnly: false, saleRateFromProduct: true });
  assert.match(missingArrivalRateMessage("Kiwi"), /^Kiwi has no sale rate yet\. Ask the Owner/);
});

test("Purchase Entry draws the arrival-only plan", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /\["stock_arrival", "Stock Arrival \(bill to follow\)"\]/, "the key can be granted in Settings");
  assert.match(app, /purchaseEntryPlan\(\{ role: user\?\.role, permissions: rolePermissionMap\.get\(user\?\.role\) \}\)/);
  assert.match(app, /const purchaseEntryKindLocked = purchasePlan\.arrivalOnly \|\| Boolean\(completionLines\)/, "the entry type is fixed for an arrival-only role");
  // Nor to a cash purchase, which has no later bill to wait for (27 Dec 2026).
  assert.match(
    app,
    /\{!purchaseEntryKindLocked && offerEntryKindForMode\(purchaseMode\) && \(\s*\n\s*<ChoiceCards choices=\{PURCHASE_ENTRY_KINDS\}/,
    "and not offered to it",
  );
  assert.match(app, /readOnly=\{purchasePlan\.saleRateFromProduct\}/, "the sale rate is the product's, shown read-only");
});

test("completed bills: Owner always, Admin by default, other roles only when ticked", async () => {
  const { canSeeCompletedBills, permissionMatrixDraft } = await import("./rolePermissions.js");
  assert.equal(canSeeCompletedBills({ role: "Owner", permissions: { completed_bills: false } }), true);
  assert.equal(canSeeCompletedBills({ role: "Admin", permissions: {} }), true);
  assert.equal(canSeeCompletedBills({ role: "Admin", permissions: { completed_bills: false } }), false, "the Owner can untick it for Admin");
  assert.equal(canSeeCompletedBills({ role: "Purchase Manager", permissions: { purchases: true } }), false);
  assert.equal(canSeeCompletedBills({ role: "Purchase Manager", permissions: { completed_bills: true } }), true);
  // A map saved before the key existed: the matrix shows the default, so saving keeps it.
  assert.equal(permissionMatrixDraft("Admin", { purchases: true }).completed_bills, true);
  assert.equal(permissionMatrixDraft("Purchase Manager", { purchases: true }).completed_bills, false);
  assert.equal(permissionMatrixDraft("Admin", { completed_bills: false }).completed_bills, false);
  const backend = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.match(backend, /const PERMISSION_KEYS = \[[\s\S]*?"completed_bills",[\s\S]*?\];/, "the server saves the key");
});
