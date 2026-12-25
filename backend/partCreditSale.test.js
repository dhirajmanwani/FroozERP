"use strict";

/**
 * Part of a bill paid now, the rest on the customer's account -- and the walk-in customers a till
 * saves on the way.
 *
 * The owner, 25 Dec 2026:
 *
 *   "payment mode me mixed payment esa b ho skta he na ki koi bnda ka bill smjh 1500 ka bana he pr
 *    usk pass abhi 1000 hi he - aur 500 vo credit rkhwa rha he. Toh vo option b hona chahiye.
 *    Pr us option k liye naam aur number save krwana zaruri he."
 *
 * Until now the cloud refused exactly this bill: "Credit sale cannot be mixed with cash or bank
 * payment in one bill". The money side needed no new machinery -- a CREDIT row is not written to
 * `sale_payments`, so a bill's outstanding has always been its total less what was really taken,
 * and `ledgerPostingMap` already places a CREDIT row on CUSTOMER_RECEIVABLE with the customer on
 * it. What was missing was a customer to owe it: with no saved account the bill was recorded
 * against the shop's own Walk-in Customer, so the udhaar was owed by nobody chaseable.
 *
 * Pinned here:
 *   - a mixed bill carrying a credit row is priced and accepted, and the credit row survives;
 *   - that bill needs a name and a number, or a saved account, or it is refused by name;
 *   - the typed name and number are saved as a customer and the bill is recorded against them;
 *   - the same number billed again reuses that customer and never renames it;
 *   - saving the contact does not re-price the bill: Mandi Tax still sees the walk-in the till
 *     priced with, so a bill cannot come back refused for not adding up to its own payments;
 *   - the credit part lands on CUSTOMER_RECEIVABLE, once, with the money actually taken beside it;
 *   - a bill with any part still owed is stored as credit_status 'PENDING'.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { loadServerApp } = require("./routeAuthCoverage");

loadServerApp();
const server = require("./server");
const { saleEntryLines } = require("./ledgerPostingMap");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

const PRODUCT_ID = 11;
const LOT_ID = 900;
const WALK_IN = { id: 1, customer_name: "Walk-in Customer", system_account: true, active: true };

/**
 * A client that answers the reads a bill makes and records every statement, with a `customers`
 * table that really remembers what was inserted into it -- the point of these tests.
 */
const saleClient = ({ customers = [], mandiTax = null } = {}) => {
  const statements = [];
  const rows = [...customers];
  let nextId = 500;
  return {
    statements,
    customers: rows,
    release: () => {},
    query: async (text, values) => {
      const sql = String(typeof text === "object" && text ? text.text : text || "").replace(/\s+/g, " ").trim();
      statements.push({ sql, values: values || [] });
      if (/^INSERT INTO customers/i.test(sql)) {
        nextId += 1;
        const row = { id: nextId, customer_name: values[0], mobile_number: values[1], notes: values[2], company_id: values[3], active: true, system_account: false };
        rows.push(row);
        return { rows: [{ id: row.id, customer_name: row.customer_name }], rowCount: 1 };
      }
      if (/FROM customers WHERE mobile_number = \$1/i.test(sql)) {
        const found = rows.filter((row) => String(row.mobile_number || "") === String(values[0]) && row.system_account !== true);
        return { rows: found.slice(0, 1), rowCount: Math.min(found.length, 1) };
      }
      if (/FROM customers WHERE id = \$1/i.test(sql)) {
        const found = rows.filter((row) => String(row.id) === String(values[0]));
        return { rows: found, rowCount: found.length };
      }
      if (/FROM customers WHERE system_account = TRUE/i.test(sql)) return { rows: [WALK_IN], rowCount: 1 };
      if (/FROM products WHERE id = ANY/i.test(sql)) {
        return { rows: [{ id: PRODUCT_ID, product_name: "Alphonso", selling_rate: "100.00", unit: "KG", category: "Fruit" }], rowCount: 1 };
      }
      if (/^SELECT[\s\S]*FROM inventory_batches/i.test(sql)) {
        return {
          rows: [{ id: LOT_ID, remaining_qty: "50.000", purchase_rate: "60.00", purchase_bill_status: "BILL_COMPLETED", temporary_sale_rate: "0", lot_name: "LOT-1", lot_size: "10" }],
          rowCount: 1,
        };
      }
      if (/FROM payment_settings/i.test(sql) && mandiTax) return { rows: [mandiTax], rowCount: 1 };
      if (/FROM sale_rate_settings/i.test(sql)) return { rows: [{ bill_level_slab_discount_enabled: false }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
};

/** A ₹1,500 bill: 15 kg at ₹100. */
const bill = (overrides = {}) => ({
  items: [{ product_id: PRODUCT_ID, inventory_batch_id: LOT_ID, quantity: 15, discount_amount: 0 }],
  branchId: 2,
  createdBy: 7,
  companyId: 1,
  customer: {},
  invoiceDiscount: 0,
  invoiceDiscountMode: "AS_BILLED",
  billDate: "2026-12-25",
  payments: [{ mode: "CASH", amount: 1000 }, { mode: "CREDIT", amount: 500 }],
  ...overrides,
});

const findStatement = (client, pattern) => client.statements.filter((statement) => pattern.test(statement.sql));

test("a mixed bill with a credit part is priced and accepted, and keeps its credit row", async () => {
  const client = saleClient();
  const payload = await server.buildSalePayload(client, bill({ customer: { name: "Ravi", mobile: "9876543210" } }));

  assert.equal(payload.error, undefined, JSON.stringify(payload.error));
  assert.equal(payload.totalAmount, 1500);
  assert.equal(payload.paymentMode, "MIXED");
  assert.deepEqual(
    payload.payments.map((payment) => [payment.mode, payment.amount]),
    [["CASH", 1000], ["CREDIT", 500]],
    "the credit row travels with the bill; it is what the ledger and credit_status read",
  );
});

test("the credit part is refused when nobody is named to owe it", async () => {
  for (const [label, customer] of [
    ["nothing typed", {}],
    ["a name but no number", { name: "Ravi" }],
    ["the walk-in placeholder with a number", { name: "Walk-in Customer", mobile: "9876543210" }],
  ]) {
    const client = saleClient();
    const payload = await server.buildSalePayload(client, bill({ customer }));
    assert.equal(payload.error?.code, "PART_CREDIT_CUSTOMER_REQUIRED", label);
    assert.equal(payload.error?.status, 400, label);
    assert.equal(findStatement(client, /^INSERT INTO customers/).length, 0, `${label}: nothing is saved`);
  }

  // A half-typed number is refused by the older check, which says exactly what is wrong with it.
  const halfTyped = saleClient();
  const refused = await server.buildSalePayload(halfTyped, bill({ customer: { name: "Ravi", mobile: "98765" } }));
  assert.equal(refused.error?.status, 400);
  assert.match(refused.error?.message, /valid customer mobile number/);
  assert.equal(findStatement(halfTyped, /^INSERT INTO customers/).length, 0);

  // A saved account is already somebody the shop can find again.
  const saved = saleClient({ customers: [{ id: 5, customer_name: "Ravi Traders", mobile_number: "9876543210", active: true }] });
  const ok = await server.buildSalePayload(saved, bill({ customer: { account_id: 5 } }));
  assert.equal(ok.error, undefined, JSON.stringify(ok.error));
  assert.equal(ok.customerId, 5);
});

test("a plain credit bill is not held to the new rule", async () => {
  // Every row CREDIT: the till already asks an Owner or Admin before one of these is rung up
  // against the walk-in account, and adding a second thing to type would break a bill that works.
  const client = saleClient();
  const payload = await server.buildSalePayload(client, bill({ payments: [{ mode: "CREDIT", amount: 1500 }] }));
  assert.equal(payload.error, undefined, JSON.stringify(payload.error));
  assert.equal(payload.paymentMode, "CREDIT");
});

test("the typed name and number are saved, and the bill is recorded against that person", async () => {
  const client = saleClient();
  const payload = await server.buildSalePayload(client, bill({ customer: { name: "Ravi", mobile: "9876543210" } }));

  assert.equal(payload.error, undefined, JSON.stringify(payload.error));
  const [insert] = findStatement(client, /^INSERT INTO customers/);
  assert.ok(insert, "the walk-in's name and number are saved as a customer");
  assert.deepEqual(insert.values.slice(0, 2), ["Ravi", "9876543210"]);
  assert.equal(insert.values[3], 1, "saved against this company");
  assert.equal(payload.customerId, client.customers.at(-1).id, "the udhaar is owed by the person, not by Walk-in Customer");
  assert.equal(payload.customerName, "Ravi");
  assert.notEqual(payload.customerId, WALK_IN.id);
});

test("the same number billed again reuses the customer and never renames it", async () => {
  const client = saleClient({ customers: [{ id: 42, customer_name: "Ravi Traders", mobile_number: "9876543210", active: true }] });
  const payload = await server.buildSalePayload(client, bill({ customer: { name: "ravi", mobile: "9876543210" } }));

  assert.equal(payload.error, undefined, JSON.stringify(payload.error));
  assert.equal(findStatement(client, /^INSERT INTO customers/).length, 0, "no second account for one person");
  assert.equal(findStatement(client, /^UPDATE customers/).length, 0, "a till never renames an account");
  assert.equal(payload.customerId, 42);
  assert.equal(payload.customerName, "Ravi Traders", "the account's own spelling, on every ledger it appears in");
});

test("saving the contact does not re-price the bill: Mandi Tax still sees a walk-in", async () => {
  /*
   * The trap this guards. Mandi Tax asks the customer account whether this is a registered
   * customer; a contact saved by the cloud is one. Had the bill been re-priced against it, the
   * cloud would have added tax the cashier never showed the customer -- and the bill would then be
   * refused for not matching its own payments, after the customer had gone.
   */
  const mandiTax = {
    enable_sales_mandi_tax: true,
    sales_mandi_tax_percent: "6.00",
    sales_mandi_tax_customer_scope: "REGISTERED_CUSTOMERS",
    sales_mandi_tax_basis: "NET_AFTER_ALL_DISCOUNTS",
    sales_mandi_tax_effective_date: null,
    sales_mandi_tax_product_scope: "ALL_PRODUCTS",
  };
  const client = saleClient({ mandiTax });
  const payload = await server.buildSalePayload(client, bill({ customer: { name: "Ravi", mobile: "9876543210" } }));

  assert.equal(payload.error, undefined, JSON.stringify(payload.error));
  assert.equal(payload.taxAmount, 0, "priced as the walk-in bill it was rung up as");
  assert.equal(payload.totalAmount, 1500, "the bill still adds up to what the counter collected");
});

test("the credit part lands on CUSTOMER_RECEIVABLE once, beside the money actually taken", () => {
  const { lines, error } = saleEntryLines({
    totalAmount: 1500,
    totalCost: 900,
    customerId: 501,
    paymentMode: "MIXED",
    payments: [{ mode: "CASH", amount: 1000 }, { mode: "CREDIT", amount: 500 }],
  });
  assert.equal(error, undefined);
  // The money side of the bill; the cost legs (COGS against inventory) are not what is in question.
  const debits = lines.filter((line) => line.debit_paise && line.account !== "COST_OF_GOODS_SOLD");
  assert.deepEqual(
    debits.map((line) => [line.account, line.debit_paise]),
    [["CASH_IN_HAND", 100000], ["CUSTOMER_RECEIVABLE", 50000]],
    "₹1,000 in the drawer and ₹500 owed -- not ₹1,500 of either, and not ₹500 twice",
  );
  const receivable = debits.find((line) => line.account === "CUSTOMER_RECEIVABLE");
  assert.equal(receivable.party_id, 501, "owed by a person, not by the air");
  assert.equal(receivable.party_type, "CUSTOMER");
});

test("a bill with any part still owed is stored as PENDING, in both paths that write one", () => {
  // `credit_status` used to be read off `payment_mode` alone, which called a part-paid bill 'PAID'.
  const writes = SOURCE.match(/credit_status[\s\S]{0,40}/g) || [];
  assert.ok(writes.length >= 2, "both the browser checkout and the sync replay write this column");
  const statuses = SOURCE.match(/\? "PENDING" : "PAID"/g) || [];
  assert.equal(statuses.length, 2, "both insert paths decide it");
  for (const match of SOURCE.matchAll(/([^\n]*)\? "PENDING" : "PAID"/g)) {
    assert.match(match[1], /requestedCreditAmount\(/, "the decision reads the credit rows, not the header mode alone");
  }
});

test("the old refusal of a mixed credit bill is gone", () => {
  assert.doesNotMatch(SOURCE, /Credit sale cannot be mixed with cash or bank payment in one bill/);
});
