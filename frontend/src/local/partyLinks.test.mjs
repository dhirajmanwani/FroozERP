import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  SET_OFF_PAYMENT_MODE,
  canOfferPartyLink,
  combinePartyRows,
  defaultSetOffAmount,
  isSetOffPayment,
  partyBalance,
  partyBalanceLine,
  partyBalanceShort,
  partyBalanceWords,
  partyLinkCandidates,
  partyLinkRequest,
  partyPaymentShortcut,
  setOffLimit,
  setOffRefusal,
} from "./partyLinks.js";

const customer = (id, extra = {}) => ({
  account_key: `CUSTOMER-${id}`, source: "CUSTOMER", source_id: id, id, account_type: "CUSTOMER",
  account_name: `Customer ${id}`, customer_name: `Customer ${id}`, receivable_balance: 0, payable_balance: 0,
  party_link_id: null, linked_account_key: null, ...extra,
});
const supplier = (id, extra = {}) => ({
  account_key: `SUPPLIER-${id}`, source: "SUPPLIER", source_id: id, id, account_type: "SUPPLIER",
  account_name: `Supplier ${id}`, supplier_name: `Supplier ${id}`, receivable_balance: 0, payable_balance: 0,
  party_link_id: null, linked_account_key: null, ...extra,
});

const linkedCustomer = customer(5, {
  customer_name: "Ravi", account_name: "Ravi", receivable_balance: 900,
  party_link_id: 1, party_account_key: "PARTY-1", linked_account_key: "SUPPLIER-40", party_net: 300,
});
const linkedSupplier = supplier(40, {
  supplier_name: "Ravi Traders", account_name: "Ravi Traders", firm_name: "Ravi & Sons", payable_balance: 600,
  party_link_id: 1, party_account_key: "PARTY-1", linked_account_key: "CUSTOMER-5", party_net: 300,
});

test("a linked pair is one line where the first of the two stood, holding both rows", () => {
  const rows = combinePartyRows([customer(1), linkedCustomer, supplier(2), linkedSupplier, supplier(3)]);
  assert.deepEqual(rows.map((row) => row.kind === "PARTY" ? row.account_key : row.account.account_key),
    ["CUSTOMER-1", "PARTY-1", "SUPPLIER-2", "SUPPLIER-3"]);
  const pair = rows[1];
  assert.equal(pair.account_name, "Ravi & Sons");
  assert.equal(pair.customer, linkedCustomer, "the customer row is kept, not copied away");
  assert.equal(pair.supplier, linkedSupplier);
  assert.equal(pair.receivable, 900);
  assert.equal(pair.payable, 600);
  assert.equal(pair.net, 300);
  assert.equal(pair.direction, "THEY_OWE_US");
});

test("a linked row whose partner is not in the list stays on its own; nothing is hidden", () => {
  const rows = combinePartyRows([linkedCustomer, supplier(2)]);
  assert.deepEqual(rows.map((row) => row.kind), ["ACCOUNT", "ACCOUNT"]);
  // Ids are opaque strings: "040" is not 40.
  const odd = { ...linkedSupplier, account_key: "SUPPLIER-040" };
  assert.deepEqual(combinePartyRows([linkedCustomer, odd]).map((row) => row.kind), ["ACCOUNT", "ACCOUNT"]);
  assert.deepEqual(combinePartyRows(null), []);
});

test("the one line says both sides and which way the balance goes; unknown is never ₹0.00", () => {
  assert.equal(partyBalanceLine({ receivable: 900, payable: 600 }), "We owe ₹600.00 · They owe ₹900.00 · Balance ₹300.00 they owe us");
  assert.equal(partyBalanceLine({ receivable: 100, payable: 250.5 }), "We owe ₹250.50 · They owe ₹100.00 · Balance ₹150.50 we owe them");
  assert.equal(partyBalanceLine({ receivable: 40, payable: 40 }), "We owe ₹40.00 · They owe ₹40.00 · Balance settled");
  assert.equal(partyBalanceLine({ receivable: null, payable: 40 }), "Balance not known. Press Refresh.");
  assert.equal(partyBalance({ receivable: "x", payable: 1 }).direction, "UNKNOWN");
  assert.equal(partyBalanceWords(-12), "₹12.00 we owe them");
  assert.equal(partyBalanceWords(0), "Settled");
  assert.equal(partyBalanceWords(undefined), "Not known");
  assert.equal(partyBalanceLine({ receivable: 900, payable: 600 }, { money: (value) => `Rs ${value}` }), "We owe Rs 600 · They owe Rs 900 · Balance Rs 300 they owe us");
});

test("the row note under a party's name says only which way the balance goes", () => {
  assert.equal(partyBalanceShort({ receivable: 0, payable: 471.87 }), "Balance ₹471.87 we owe them");
  assert.equal(partyBalanceShort({ receivable: 900, payable: 600 }), "Balance ₹300.00 they owe us");
  assert.equal(partyBalanceShort({ receivable: 40, payable: 40 }), "Balance settled");
  assert.equal(partyBalanceShort({ receivable: null, payable: 40 }), "Balance not known. Press Refresh.");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /party-name-cell">\n\s+\{pair\.account_name\}\n\s+<small className="cell-note">\{partyBalanceShort\(pair, \{ money: partyMoney \}\)\}<\/small>/);
});

test("the set-off starts at the smaller side and is refused above it", () => {
  assert.equal(setOffLimit({ receivable: 900, payable: 600 }), 600);
  assert.equal(defaultSetOffAmount({ receivable: 900, payable: 600 }), "600.00");
  assert.equal(defaultSetOffAmount({ receivable: 120.555, payable: 500 }), "120.56");
  assert.equal(defaultSetOffAmount({ receivable: -5, payable: 500 }), "", "an advance leaves nothing to settle");
  assert.equal(defaultSetOffAmount({ receivable: null, payable: 500 }), "");
  assert.equal(setOffRefusal("600", { receivable: 900, payable: 600 }), null);
  assert.match(setOffRefusal("600.01", { receivable: 900, payable: 600 }), /At most ₹600\.00/);
  assert.equal(setOffRefusal("", { receivable: 900, payable: 600 }), "Enter the amount to settle.");
  assert.equal(setOffRefusal("0", { receivable: 900, payable: 600 }), "Enter the amount to settle.");
  assert.equal(setOffRefusal("10", { receivable: 0, payable: 600 }), "Nothing to settle: one side owes nothing right now.");
  assert.match(setOffRefusal("10", { receivable: undefined, payable: 600 }), /not known/);
});

test("Pay or Receive on the pair follows the sign of the balance", () => {
  const both = { customerPayments: true, supplierPayments: true };
  const [theyOwe] = combinePartyRows([linkedCustomer, linkedSupplier]);
  assert.deepEqual(
    (({ action, label, amount, account }) => ({ action, label, amount, key: account.account_key }))(partyPaymentShortcut(theyOwe, both)),
    { action: "RECEIVE_CUSTOMER", label: "Receive", amount: "300.00", key: "CUSTOMER-5" },
  );
  const [weOwe] = combinePartyRows([{ ...linkedCustomer, receivable_balance: 100 }, { ...linkedSupplier, payable_balance: 250.5 }]);
  const pay = partyPaymentShortcut(weOwe, both);
  assert.equal(pay.action, "PAY_SUPPLIER");
  assert.equal(pay.amount, "150.50");
  assert.equal(pay.account.account_key, "SUPPLIER-40");
  assert.equal(partyPaymentShortcut(weOwe, { customerPayments: true }), null, "a role without supplier payments gets no Pay");
  const [even] = combinePartyRows([{ ...linkedCustomer, receivable_balance: 50 }, { ...linkedSupplier, payable_balance: 50 }]);
  assert.equal(partyPaymentShortcut(even, both), null);
  assert.equal(partyPaymentShortcut({ kind: "ACCOUNT" }, both), null);
});

test("Same firm as…: only an unlinked customer or supplier, offered the other kind", () => {
  const walkIn = customer(1, { system_account: true });
  const other = { account_key: "ACCOUNT-3", source: "ACCOUNT", account_type: "OTHER", account_name: "Rent" };
  const accounts = [walkIn, customer(6, { account_name: "Mohan" }), linkedCustomer, supplier(42, { account_name: "B Mandi" }), supplier(43, { account_name: "A Mandi" }), linkedSupplier, other];
  assert.equal(canOfferPartyLink(walkIn), false);
  assert.equal(canOfferPartyLink(linkedCustomer), false);
  assert.equal(canOfferPartyLink(other), false);
  assert.deepEqual(partyLinkCandidates(accounts[1], accounts).map((row) => row.account_key), ["SUPPLIER-43", "SUPPLIER-42"]);
  assert.deepEqual(partyLinkCandidates(accounts[3], accounts).map((row) => row.account_key), ["CUSTOMER-6"], "never the Walk-in, never a linked one");
  assert.deepEqual(partyLinkCandidates(linkedCustomer, accounts), []);
  assert.deepEqual(partyLinkRequest(accounts[3], accounts[1]), { customer_id: "6", supplier_id: "42" });
  assert.equal(partyLinkRequest(accounts[1], customer(9)), null);
});

test("a set-off payment is recognised by its mode or its reference", () => {
  assert.equal(SET_OFF_PAYMENT_MODE, "SET_OFF");
  assert.equal(isSetOffPayment({ payment_mode: "SET_OFF" }), true);
  assert.equal(isSetOffPayment({ payment_mode: "CASH", set_off_ref: "SETOFF-1-x" }), true);
  assert.equal(isSetOffPayment({ payment_mode: "CASH" }), false);
  assert.equal(isSetOffPayment(null), false);
});

test("Accounts draws the pair from this module and keeps the gross totals", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("function AccountsModule(");
  const end = app.indexOf("\nclass SettingsSectionErrorBoundary", start);
  const accounts = app.slice(start, end);
  assert.match(accounts, /combinePartyRows\(filteredAccounts\)/);
  assert.match(accounts, /partyBalanceLine\(/);
  assert.match(accounts, /defaultSetOffAmount\(/);
  assert.match(accounts, /partyPaymentShortcut\(/);
  assert.match(accounts, /\/accounts\/party-links\/\$\{[^}]+\}\/settle/);
  assert.match(accounts, /Same firm as…/);
  assert.match(accounts, /Settle against each other/);
  // The Outstanding cards stay the server's gross receivable and payable.
  assert.match(accounts, /<SummaryMetric label="Total Receivable" value=\{currency\.format\(outstandingView\.totalReceivable\)\} featured \/>/);
  assert.match(accounts, /<SummaryMetric label="Total Payable" value=\{currency\.format\(outstandingView\.totalPayable\)\} featured \/>/);
  // A set-off is cancelled, never edited.
  assert.match(accounts, /disabled=\{row\.cancelled \|\| isSetOffPayment\(row\)\}/);
});
