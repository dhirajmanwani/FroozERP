import test from "node:test";
import assert from "node:assert/strict";

import {
  buildCustomerContacts,
  isBillableMobile,
  isPlaceholderCustomerName,
  matchCustomerContacts,
  normalizeMobile,
  partCreditCustomerRequirement,
  PART_CREDIT_MOBILE_REQUIRED,
  PART_CREDIT_NAME_REQUIRED,
} from "./posCustomerContacts.js";

test("a number is the same number however it was typed", () => {
  assert.equal(normalizeMobile("+91 98765-43210"), "919876543210");
  assert.equal(normalizeMobile("98765 43210"), "9876543210");
  assert.equal(normalizeMobile(null), "");
  assert.equal(isBillableMobile("9876543210"), true);
  assert.equal(isBillableMobile("98765"), false, "a half-typed number is not a number a bill can carry");
  assert.equal(isBillableMobile("98765 43210"), true);
});

test("the walk-in placeholder is not a person", () => {
  assert.equal(isPlaceholderCustomerName("Walk-in Customer"), true);
  assert.equal(isPlaceholderCustomerName(" "), true);
  assert.equal(isPlaceholderCustomerName("Ravi"), false);
});

test("saved accounts and bills billed here become one list, accounts first", () => {
  const contacts = buildCustomerContacts({
    accounts: [
      { id: 7, customer_name: "Ravi Traders", mobile_number: "9876543210" },
      { id: 1, customer_name: "Walk-in Customer", mobile_number: null, system_account: true },
      { id: 9, customer_name: "Closed Shop", mobile_number: "9000000000", active: false },
    ],
    bills: [
      { customer_name: "Sunil", customer_mobile: "9811122233", bill_datetime: "2026-12-24T10:00" },
      { customer_name: "Ravi bhai", customer_mobile: "9876543210", bill_datetime: "2026-12-25T09:00" },
      { customer_name: "Walk-in Customer", customer_mobile: "9555555555", bill_datetime: "2026-12-25T09:30" },
    ],
  });

  assert.deepEqual(
    contacts.map((contact) => [contact.name, contact.mobile, contact.source, contact.accountId]),
    [
      ["Ravi Traders", "9876543210", "ACCOUNT", "7"],
      ["Sunil", "9811122233", "BILL", ""],
    ],
  );
  // The account keeps its own spelling, but it is known to have been billed yesterday.
  assert.equal(contacts[0].lastBilledAt, "2026-12-25T09:00");
});

test("a system account, an inactive one and a placeholder name are left out", () => {
  const contacts = buildCustomerContacts({
    accounts: [{ id: 1, customer_name: "Walk-in Customer", mobile_number: "9999999999", system_account: true }],
    bills: [{ customer_name: "Customer", customer_mobile: "9888888888" }],
  });
  assert.deepEqual(contacts, []);
});

test("one number typed twice is one person, with the newest name", () => {
  const contacts = buildCustomerContacts({
    bills: [
      { customer_name: "Meena", customer_mobile: "9700000001", bill_datetime: "2026-12-20T08:00" },
      { customer_name: "Meena Devi", customer_mobile: "9700000001", bill_datetime: "2026-12-24T08:00" },
    ],
  });
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, "Meena Devi");
  assert.equal(contacts[0].lastBilledAt, "2026-12-24T08:00");
});

test("one or two digits are enough to be offered, and the start of the number comes first", () => {
  const contacts = buildCustomerContacts({
    bills: [
      { customer_name: "Asha", customer_mobile: "9811122233" },
      { customer_name: "Bharat", customer_mobile: "7298111222" },
      { customer_name: "Chetan", customer_mobile: "9123456780" },
    ],
  });
  assert.deepEqual(matchCustomerContacts(contacts, "98").map((contact) => contact.name), ["Asha", "Bharat"]);
  // Numbers that start with the digit come before numbers that merely contain it.
  assert.deepEqual(matchCustomerContacts(contacts, "9").map((contact) => contact.name), ["Asha", "Chetan", "Bharat"]);
  assert.deepEqual(matchCustomerContacts(contacts, "1222").map((contact) => contact.name), ["Asha", "Bharat"]);
});

test("a typed name matches too, and nothing typed offers nothing", () => {
  const contacts = buildCustomerContacts({ bills: [{ customer_name: "Asha", customer_mobile: "9811122233" }] });
  assert.deepEqual(matchCustomerContacts(contacts, "as").map((contact) => contact.mobile), ["9811122233"]);
  assert.deepEqual(matchCustomerContacts(contacts, "sha").map((contact) => contact.mobile), ["9811122233"]);
  assert.deepEqual(matchCustomerContacts(contacts, ""), [], "an empty box is not a search for everybody");
  assert.deepEqual(matchCustomerContacts(contacts, "zz"), []);
  assert.deepEqual(matchCustomerContacts(null, "as"), []);
});

test("the list is capped, so the box never covers the bill", () => {
  const bills = Array.from({ length: 20 }, (_, index) => ({
    customer_name: `Customer ${index}`,
    customer_mobile: `98111222${String(index).padStart(2, "0")}`,
  }));
  assert.equal(matchCustomerContacts(buildCustomerContacts({ bills }), "98").length, 6);
  assert.equal(matchCustomerContacts(buildCustomerContacts({ bills }), "98", { limit: 3 }).length, 3);
});

test("a part-credit bill needs a name and a number, or a saved account", () => {
  const nothing = partCreditCustomerRequirement({ creditAmount: 500, customer: { name: "", mobile: "" } });
  assert.equal(nothing.field, "name");
  assert.equal(
    partCreditCustomerRequirement({ creditAmount: 500, customer: { name: "Ravi", mobile: "98765" } }).field,
    "mobile"
  );
  assert.equal(partCreditCustomerRequirement({ creditAmount: 0, customer: {} }).field, "");
  assert.equal(nothing.ok, false);
  assert.equal(nothing.message, PART_CREDIT_NAME_REQUIRED);

  const named = partCreditCustomerRequirement({ creditAmount: 500, customer: { name: "Ravi", mobile: "98765" } });
  assert.equal(named.ok, false);
  assert.equal(named.message, PART_CREDIT_MOBILE_REQUIRED);

  assert.equal(partCreditCustomerRequirement({ creditAmount: 500, customer: { name: "Ravi", mobile: "9876543210" } }).ok, true);
  assert.equal(
    partCreditCustomerRequirement({ creditAmount: 500, customer: { account_id: "7", name: "", mobile: "" } }).ok,
    true,
    "a saved account is already somebody the shop can find again",
  );
  // The system walk-in account is not a customer the money can be owed by.
  assert.equal(
    partCreditCustomerRequirement({ creditAmount: 500, customer: { account_id: "1", system_account: true } }).ok,
    false,
  );
  // Nothing on credit: a fully paid walk-in bill still needs nothing typed.
  assert.equal(partCreditCustomerRequirement({ creditAmount: 0, customer: {} }).ok, true);
  assert.equal(partCreditCustomerRequirement({}).ok, true);
});
