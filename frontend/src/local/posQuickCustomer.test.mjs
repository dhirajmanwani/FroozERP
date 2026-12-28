import test from "node:test";
import assert from "node:assert/strict";

import {
  customerFromQuickAccount,
  findCustomerByMobile,
  QUICK_CUSTOMER_MOBILE_REQUIRED,
  QUICK_CUSTOMER_NAME_REQUIRED,
  quickCustomerDraft,
  quickCustomerPayload,
  validateQuickCustomer,
} from "./posQuickCustomer.js";

const customers = [
  { id: 7, customer_name: "Ravi Traders", mobile_number: "9876543210" },
  { id: 9, customer_name: "Sunita Devi", mobile_number: "98 7700 1122" },
];

test("the form opens with whatever the cashier already typed on the bill", () => {
  assert.deepEqual(quickCustomerDraft({ name: "Imran Bhai", mobile: "98-123 45678" }), {
    name: "Imran Bhai",
    mobile: "9812345678",
    address: "",
  });
});

test("the walk-in placeholder is not a name to open an account with", () => {
  assert.equal(quickCustomerDraft({ name: "Walk-in Customer" }).name, "");
  assert.equal(validateQuickCustomer({ draft: { name: "walk in", mobile: "9812345678" } }).message, QUICK_CUSTOMER_NAME_REQUIRED);
  assert.equal(validateQuickCustomer({ draft: { name: "", mobile: "9812345678" } }).field, "name");
});

test("a number under ten digits is refused, and says why", () => {
  const check = validateQuickCustomer({ draft: { name: "Imran Bhai", mobile: "98123" } });
  assert.equal(check.ok, false);
  assert.equal(check.field, "mobile");
  assert.equal(check.message, QUICK_CUSTOMER_MOBILE_REQUIRED);
});

test("a name and a number are enough", () => {
  const check = validateQuickCustomer({ draft: { name: "Imran Bhai", mobile: "9812345678" }, customers });
  assert.deepEqual(check, { ok: true, message: "", field: "", existing: null });
});

test("a number that is already somebody's offers that account instead of a second one", () => {
  const check = validateQuickCustomer({ draft: { name: "Ravi", mobile: "9876543210" }, customers });
  assert.equal(check.ok, false);
  assert.equal(check.existing.id, 7);
  assert.match(check.message, /Ravi Traders already has this number/);
});

test("the match ignores how the number was typed, on either side", () => {
  assert.equal(findCustomerByMobile(customers, "98 7700-1122").id, 9);
  assert.equal(findCustomerByMobile(customers, "9877001122").id, 9);
  assert.equal(findCustomerByMobile(customers, "98770"), null);
  assert.equal(findCustomerByMobile(null, "9877001122"), null);
});

test("the payload carries no money, and is trimmed", () => {
  assert.deepEqual(quickCustomerPayload({ name: "  Imran Bhai ", mobile: "98-1234-5678", address: " Sadar Bazar " }), {
    customer_name: "Imran Bhai",
    mobile_number: "9812345678",
    address: "Sadar Bazar",
  });
  assert.equal(quickCustomerPayload({ name: "A", mobile: "9812345678" }).address, null);
});

test("the saved account becomes the bill's customer", () => {
  assert.deepEqual(customerFromQuickAccount({ id: 31, customer_name: "Imran Bhai", mobile_number: "9812345678" }), {
    account_id: "31",
    name: "Imran Bhai",
    mobile: "9812345678",
  });
});
