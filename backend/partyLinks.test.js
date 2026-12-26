"use strict";

/**
 * One firm as both customer and supplier (2 Dec 2026): the rules in `partyLinks.js`, the routes
 * against a real Postgres (PGlite), and source pins for what a stub cannot show -- company scoping,
 * the locked re-read inside a set-off, and that a set-off ('SET_OFF') is in no cash, bank or
 * payment-mode figure anywhere.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  SET_OFF_PAYMENT_MODE,
  partyNet,
  setOffLimit,
  decideSetOff,
  parsePartyAccountKey,
  partyDisplayName,
  mergePartyLedgers,
} = require("./partyLinks");

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

test("net is what they owe us less what we owe them; an unknown side is null, never 0", () => {
  assert.equal(partyNet({ receivable: 900, payable: 600 }), 300);
  assert.equal(partyNet({ receivable: "100.10", payable: "250.15" }), -150.05);
  assert.equal(partyNet({ receivable: -50, payable: 0 }), -50, "a customer advance is money we hold for them");
  assert.equal(partyNet({ receivable: null, payable: 10 }), null);
  assert.equal(partyNet({ receivable: 10, payable: "abc" }), null);
  assert.equal(partyNet({ receivable: 10 }), null);
});

test("the most that can be set off is the smaller side; an advance on either side allows nothing", () => {
  assert.equal(setOffLimit({ receivable: 900, payable: 600 }), 600);
  assert.equal(setOffLimit({ receivable: 120.555, payable: 500 }), 120.56);
  assert.equal(setOffLimit({ receivable: -20, payable: 500 }), 0);
  assert.equal(setOffLimit({ receivable: 500, payable: -1 }), 0);
  assert.equal(setOffLimit({ receivable: 0, payable: 0 }), 0);
  assert.equal(setOffLimit({ receivable: undefined, payable: 5 }), null);
});

test("a set-off is more than zero and at most the smaller side, rounded to the paisa", () => {
  const ok = decideSetOff({ amount: "600", receivable: 900, payable: 600 });
  assert.equal(ok.ok, true);
  assert.equal(ok.amount, 600);
  assert.equal(ok.receivableAfter, 300);
  assert.equal(ok.payableAfter, 0);
  assert.equal(ok.net, 300, "both sides move together, so the net does not change");

  assert.equal(decideSetOff({ amount: 600.004, receivable: 900, payable: 600 }).ok, true, "half a paisa over rounds away");
  const over = decideSetOff({ amount: 600.01, receivable: 900, payable: 600 });
  assert.equal(over.code, "SET_OFF_TOO_LARGE");
  assert.equal(over.limit, 600);
  assert.match(over.message, /₹600\.00/);

  assert.equal(decideSetOff({ amount: 0, receivable: 900, payable: 600 }).code, "INVALID_SET_OFF_AMOUNT");
  assert.equal(decideSetOff({ amount: -5, receivable: 900, payable: 600 }).code, "INVALID_SET_OFF_AMOUNT");
  assert.equal(decideSetOff({ amount: "", receivable: 900, payable: 600 }).code, "INVALID_SET_OFF_AMOUNT");
  assert.equal(decideSetOff({ amount: 0.004, receivable: 900, payable: 600 }).code, "INVALID_SET_OFF_AMOUNT", "rounds to nothing");
  assert.equal(decideSetOff({ amount: 10, receivable: 0, payable: 600 }).code, "NOTHING_TO_SET_OFF");
  assert.equal(decideSetOff({ amount: 10, receivable: 300, payable: -40 }).code, "NOTHING_TO_SET_OFF");
  assert.equal(decideSetOff({ amount: 10, receivable: null, payable: 600 }).code, "BALANCE_UNKNOWN");
});

test("PARTY keys and the firm's name", () => {
  assert.equal(parsePartyAccountKey("PARTY-12"), 12);
  assert.equal(parsePartyAccountKey(" PARTY-3 "), 3);
  for (const bad of ["PARTY-0", "PARTY-", "CUSTOMER-5", "PARTY-1-2", "PARTY-x", null, undefined, "party-4"]) {
    assert.equal(parsePartyAccountKey(bad), null, String(bad));
  }
  assert.equal(partyDisplayName({ customer: { customer_name: "Ravi" }, supplier: { supplier_name: "Ravi Traders", firm_name: "Ravi & Sons" } }), "Ravi & Sons");
  assert.equal(partyDisplayName({ customer: { customer_name: "Ravi", firm_name: "R Fruits" }, supplier: { supplier_name: "Ravi" } }), "R Fruits");
  assert.equal(partyDisplayName({ customer: { customer_name: "Ravi" }, supplier: { supplier_name: "ravi" } }), "Ravi");
  assert.equal(partyDisplayName({ customer: { customer_name: "Ravi" }, supplier: { supplier_name: "Mohan" } }), "Ravi / Mohan");
});

test("the combined ledger runs one balance, + they owe us, each row saying its side", () => {
  const customerLedger = [
    { date: "2026-11-01", transaction_type: "Sale", debit: 1000, credit: 0, balance: 1000, created_at: "2026-11-01T05:00:00Z" },
    { date: "2026-11-03", transaction_type: "Customer Payment", debit: 0, credit: 100, balance: 900, created_at: "2026-11-03T05:00:00Z" },
  ];
  const supplierLedger = [
    { date: "2026-08-01", transaction_type: "Opening Balance", debit: 50, credit: 0, balance: 50 },
    { date: "2026-11-02", transaction_type: "Purchase", debit: 600, credit: 0, balance: 650, created_at: "2026-11-02T05:00:00Z" },
    { date: "2026-11-03", transaction_type: "Supplier Payment", debit: 0, credit: 200, balance: 450, created_at: "2026-11-03T04:00:00Z" },
  ];
  const rows = mergePartyLedgers({ customerLedger, supplierLedger });
  assert.deepEqual(rows.map((row) => [row.transaction_type, row.side_label, row.debit, row.credit, row.balance]), [
    ["Opening Balance", "Purchase/Payment", 0, 50, -50],
    ["Sale", "Sale/Receipt", 1000, 0, 950],
    ["Purchase", "Purchase/Payment", 0, 600, 350],
    ["Supplier Payment", "Purchase/Payment", 200, 0, 550],
    ["Customer Payment", "Sale/Receipt", 0, 100, 450],
  ]);
  // Ends on receivable (900) less payable (450).
  assert.equal(rows.at(-1).balance, partyNet({ receivable: 900, payable: 450 }));
  assert.equal(rows.some((row) => "created_at" in row), false, "the sort key stays on the server");
  assert.deepEqual(mergePartyLedgers({}), []);
});

// ---------------------------------------------------------------------------------------------
// Source pins
// ---------------------------------------------------------------------------------------------

const serverSource = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const code = serverSource
  .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
  .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const assistantCode = fs.readFileSync(path.join(__dirname, "aiBusinessAssistantService.js"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const routeBody = (registration) => {
  const start = code.indexOf(registration);
  assert.notEqual(start, -1, `${registration} is not registered`);
  const end = code.indexOf("\n});", start);
  return code.slice(start, end);
};

test("every party_links statement is scoped by company", () => {
  const statements = [...code.matchAll(/`[^`]*\bparty_links\b[^`]*`/g)].map((match) => match[0])
    .filter((sql) => /\b(FROM|INTO|UPDATE)\s+party_links\b/i.test(sql));
  assert.ok(statements.length >= 4, "the link list, link, unlink and settle each read or write party_links");
  for (const sql of statements) {
    assert.match(sql, /company_id/, `party_links statement without a company: ${sql.slice(0, 120)}`);
  }
  assert.match(code, /const loadActivePartyLinks = async \(\{ companyId[^]*?if \(!parsePositiveInteger\(companyId\)\) throw/);
  // Both accounts of a new link are this company's (or carry none, as the account list shows them).
  const link = routeBody('app.post("/accounts/party-links"');
  assert.match(link, /FROM customers\s+WHERE id = \$1 AND \(company_id IS NULL OR company_id = \$2\)/);
  assert.match(link, /FROM suppliers\s+WHERE id = \$1 AND \(company_id IS NULL OR company_id = \$2\)/);
  assert.match(link, /system_account === true/, "the Walk-in customer is refused");
  assert.match(link, /requireRateManager\(req\.auth\.userId\)/);
  assert.match(routeBody('app.delete("/accounts/party-links/:id"'), /WHERE id = \$2 AND company_id = \$3 AND unlinked_at IS NULL/);
  assert.doesNotMatch(code, /DELETE FROM party_links/, "an unlink stamps unlinked_at; nothing is deleted");
});

test("a set-off locks the link and both accounts, then re-reads both balances on its own transaction", () => {
  const settle = routeBody('app.post("/accounts/party-links/:id/settle"');
  const at = (pattern) => {
    const index = settle.search(pattern);
    assert.notEqual(index, -1, `missing: ${pattern}`);
    return index;
  };
  const guard = at(/requireRateManager\(req\.auth\.userId, client\)/);
  const begin = at(/client\.query\("BEGIN"\)/);
  const lockLink = at(/FROM party_links\s+WHERE id = \$1 AND company_id = \$2 AND unlinked_at IS NULL\s+FOR UPDATE/);
  const lockCustomer = at(/FROM customers WHERE id = \$1 AND \(company_id IS NULL OR company_id = \$2\) FOR UPDATE/);
  const lockSupplier = at(/FROM suppliers WHERE id = \$1 AND \(company_id IS NULL OR company_id = \$2\) FOR UPDATE/);
  const readCustomer = at(/getCustomerSummaryRows\(\{ customerId: link\.customer_id, companyId, db: client \}\)/);
  const readSupplier = at(/getSupplierSummaryRows\(\{ supplierId: link\.supplier_id, companyId, db: client \}\)/);
  const decide = at(/partyLinkRules\.decideSetOff\(/);
  const insertReceipt = at(/INSERT INTO customer_payments/);
  const insertPayment = at(/INSERT INTO supplier_payments/);
  const commit = at(/client\.query\("COMMIT"\)/);
  assert.ok(guard < begin, "Owner/Admin is checked before anything is written");
  assert.ok(begin < lockLink && lockLink < lockCustomer && lockCustomer < lockSupplier, "locks in order, inside the transaction");
  assert.ok(lockSupplier < readCustomer && lockSupplier < readSupplier, "balances are read after the locks");
  assert.ok(readCustomer < decide && readSupplier < decide && decide < insertReceipt, "the amount is checked against the fresh balances");
  assert.ok(insertReceipt < commit && insertPayment < commit);
  // The books, inside the same transaction and before the commit. A set-off used to reach the
  // operational tables and no ledger at all -- the only money document of this shop that did.
  const post = at(/postSetOffEntry\(client, \{/);
  assert.ok(insertPayment < post && post < commit, "the set-off posts after both halves and before the commit");
  assert.match(settle, /setOffRef,/, "the voucher is keyed by the ref the two halves share");
  assert.match(settle, /if \(setOffPosting\.error\) return rejectLedgerPosting\(client, res, setOffPosting\);/,
    "a refused posting takes the whole set-off down, like every other money document");
  assert.match(settle, /VALUES \(\$1, \$2, \$3, 'SET_OFF'/, "the receipt is a set-off");
  assert.match(settle, /VALUES \(\$1, \$2, \$3, 0, 'SET_OFF'/, "the supplier payment is a set-off with no rebate");
  // The balance readers really do run on the client they are handed.
  assert.match(code, /const getSupplierSummaryRows = async \(\{[^}]*db = null \} = \{\}\) => \{[^]*?const result = await \(db \|\| pool\)\.query\(/);
  assert.match(code, /const getCustomerSummaryRows = async \(\{[^}]*db = null \} = \{\}\) => \{[^]*?const result = await \(db \|\| pool\)\.query\(/);
});

test("a set-off can only be written by the settle route: no payment form accepts SET_OFF", () => {
  const supplierModes = code.match(/const SUPPLIER_PAYMENT_MODES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(supplierModes);
  assert.doesNotMatch(supplierModes[1], /SET_OFF/);
  assert.match(routeBody('app.post("/customer-payments"'), /\["CASH", "UPI", "CARD", "BANK_TRANSFER"\]\.includes\(paymentMode\)/);
  const inserts = [...code.matchAll(/'SET_OFF'/g)].length;
  assert.ok(inserts > 0);
  assert.equal(SET_OFF_PAYMENT_MODE, "SET_OFF");
});

test("a set-off is in no cash, bank or payment-mode figure", () => {
  // The cash book (and so the balance sheet's cash and bank, and the all-shops summary built on it).
  const cashBook = code.slice(code.indexOf("const getCashBookReport = async"), code.indexOf("const filteredRows = result.rows", code.indexOf("const getCashBookReport = async")));
  assert.match(cashBook, /cp\.payment_mode IS DISTINCT FROM 'SET_OFF'/);
  assert.match(cashBook, /sp\.payment_mode IS DISTINCT FROM 'SET_OFF'/);
  // ...and the mode groups the cash book and the Day Book's Cash/Bank filters use name no set-off.
  const bankModes = code.match(/const BANK_PAYMENT_MODES = \[([^\]]*)\]/);
  assert.ok(bankModes);
  assert.doesNotMatch(bankModes[1], /SET_OFF/);
  assert.match(code, /if \(mode === "CASH" \|\| mode === "CASH_REFUND"\) return "CASH";/);

  // The Dashboard's "paid to suppliers today". `$2::date` is the shop's day, handed in as a
  // parameter: `CURRENT_DATE` on a hosted Postgres is the UTC date, so until 05:30 IST this tile
  // answered for yesterday.
  assert.match(code, /SUM\(payment_amount\) FROM supplier_payments WHERE branch_id = \$1 AND payment_date = \$2::date AND cancelled = FALSE AND payment_mode IS DISTINCT FROM 'SET_OFF'/);

  // Every statement that adds payments up by mode, in the server and in FROST: either it leaves
  // the set-off out, or it only counts named money modes (CASH, UPI, ...), which never include it.
  // The SQL around each read of the two payment tables: the template literal that encloses it.
  const enclosingTemplates = (source) => {
    const found = new Set();
    for (const match of source.matchAll(/\b(?:FROM|JOIN)\s+(?:customer_payments|supplier_payments)\b/g)) {
      const start = source.lastIndexOf("`", match.index);
      const end = source.indexOf("`", match.index);
      if (start !== -1 && end !== -1) found.add(source.slice(start, end + 1));
    }
    return [...found];
  };
  const byMode = [...enclosingTemplates(code), ...enclosingTemplates(assistantCode)]
    .filter((sql) => /SUM\((?:[a-z]+\.)?payment_amount\)|THEN (?:[a-z]+\.)?payment_amount\b|payment_amount AS amount\b/.test(sql) && /payment_mode/.test(sql));
  assert.ok(byMode.length >= 6, `expected the mode summaries to be found, found ${byMode.length}`);
  for (const sql of byMode) {
    if (/IS DISTINCT FROM 'SET_OFF'/.test(sql)) continue;
    // Named modes only: every payment_mode test is `= 'X'` or `IN ('X', ...)`, or a 'CREDIT' exclusion
    // on sale_payments; nothing groups by the mode itself.
    assert.doesNotMatch(sql, /GROUP BY[^)]*\bpayment_mode\b/, `groups payments by mode without leaving the set-off out:\n${sql.slice(0, 300)}`);
    const tests = [...sql.matchAll(/payment_mode\s*(=|IN|IS DISTINCT FROM|<>|!=)\s*(\([^)]*\)|'[^']*')/g)];
    for (const [whole, operator, operand] of tests) {
      assert.doesNotMatch(operand, /SET_OFF/, whole);
      if (operator === "IS DISTINCT FROM" || operator === "<>" || operator === "!=") {
        assert.equal(operand, "'CREDIT'", `an exclusion other than CREDIT would let a set-off in: ${whole}`);
      }
    }
  }

  // FROST: the cash drawer counts CASH only, and collections leave the set-off out.
  assert.match(assistantCode, /FROM customer_payments\s+WHERE payment_date BETWEEN \$1 AND \$2 AND payment_mode = 'CASH'/);
  assert.match(assistantCode, /FROM supplier_payments\s+WHERE payment_date BETWEEN \$1 AND \$2 AND payment_mode = 'CASH'/);
  assert.match(assistantCode, /FROM customer_payments\s+WHERE payment_date BETWEEN \$1 AND \$2 AND cancelled IS DISTINCT FROM TRUE\s+AND branch_id = \$3\s+(?:--[^\n]*\s+)?AND payment_mode IS DISTINCT FROM 'SET_OFF'/);
});

test("cancelling either half of a set-off cancels both, and neither half can be edited", () => {
  for (const registration of ['app.post("/accounts/payments/:paymentKey/cancel"', 'app.post("/supplier-payments/:id/cancel"']) {
    const body = routeBody(registration);
    assert.match(body, /if \(oldPayment\.set_off_ref\) \{\s*if \(!\(await requireRateManager\(req\.auth\.userId, client\)\)\)/);
    assert.match(body, /cancelSetOffPair\(client, \{ setOffRef: oldPayment\.set_off_ref, cancelledBy, reason \}\)/);
  }
  assert.equal((routeBody('app.post("/accounts/payments/:paymentKey/cancel"').match(/cancelSetOffPair\(/g) || []).length, 2, "customer side and supplier side");
  for (const registration of ['app.put("/accounts/payments/:paymentKey"', 'app.put("/supplier-payments/:id"']) {
    assert.match(routeBody(registration), /if \(oldPayment\.set_off_ref\) \{\s*await client\.query\("ROLLBACK"\);\s*return res\.status\(409\)\.json\(SET_OFF_EDIT_REFUSAL\)/);
  }
  assert.equal((routeBody('app.put("/accounts/payments/:paymentKey"').match(/SET_OFF_EDIT_REFUSAL/g) || []).length, 2);
});

// ---------------------------------------------------------------------------------------------
// The routes, against PGlite
// ---------------------------------------------------------------------------------------------

const {
  loadServerApp,
  probe,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

const app = loadServerApp();
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const token = issueDeviceSession({ userId: 7, deviceId: "FZDEV-PARTY", companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const SCHEMA = `
  CREATE TABLE branches (id INTEGER PRIMARY KEY, company_id INTEGER, active BOOLEAN DEFAULT TRUE);
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, customer_name TEXT, customer_type TEXT DEFAULT 'RETAIL', firm_name TEXT, mobile_number TEXT,
    gst_number TEXT, whatsapp_number TEXT, whatsapp_opt_in BOOLEAN DEFAULT TRUE, system_account BOOLEAN DEFAULT FALSE,
    active BOOLEAN DEFAULT TRUE, opening_balance NUMERIC(14,2) DEFAULT 0, company_id INTEGER, created_at TIMESTAMP DEFAULT '2026-08-01'
  );
  CREATE TABLE suppliers (
    id INTEGER PRIMARY KEY, supplier_name TEXT, firm_name TEXT, mobile_number TEXT, city TEXT, gst_number TEXT,
    whatsapp_number TEXT, whatsapp_opt_in BOOLEAN DEFAULT TRUE, supplier_type TEXT DEFAULT 'LOCAL_SUPPLIER',
    opening_balance NUMERIC(14,2) DEFAULT 0, active BOOLEAN DEFAULT TRUE, company_id INTEGER, created_at TIMESTAMP DEFAULT '2026-08-01'
  );
  CREATE TABLE accounts (id INTEGER PRIMARY KEY, account_name TEXT, account_type TEXT, opening_balance NUMERIC(14,2) DEFAULT 0, active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT '2026-08-01');
  CREATE TABLE products (id INTEGER PRIMARY KEY, product_name TEXT, unit TEXT, category TEXT);
  CREATE TABLE sales (
    id INTEGER PRIMARY KEY, invoice_no TEXT, customer_id INTEGER, customer_name TEXT, customer_mobile TEXT,
    sale_date DATE, total_amount NUMERIC(14,2), total_cost NUMERIC(14,2), profit NUMERIC(14,2),
    other_charges_amount NUMERIC(14,2) DEFAULT 0,
    sale_status TEXT DEFAULT 'COMPLETED', payment_mode TEXT, branch_id INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE sale_items (id INTEGER PRIMARY KEY, sale_id INTEGER, product_id INTEGER, quantity NUMERIC(14,3), selling_rate NUMERIC(14,2), amount NUMERIC(14,2));
  CREATE TABLE inventory_batches (
    id INTEGER PRIMARY KEY, product_id INTEGER, branch_id INTEGER, remaining_qty NUMERIC(14,3), purchase_rate NUMERIC(14,2),
    effective_cost_per_unit NUMERIC(14,4), batch_status TEXT, lot_name TEXT, created_at TIMESTAMP DEFAULT '2026-08-01'
  );
  CREATE TABLE sale_batch_allocations (id INTEGER PRIMARY KEY, sale_item_id INTEGER, inventory_batch_id INTEGER);
  CREATE TABLE sale_payments (id SERIAL PRIMARY KEY, sale_id INTEGER, amount NUMERIC(14,2), payment_mode TEXT, status TEXT DEFAULT 'POSTED');
  CREATE TABLE sale_returns (
    id SERIAL PRIMARY KEY, return_no TEXT, sale_id INTEGER, customer_name TEXT, return_date DATE, refund_type TEXT,
    return_reason TEXT, total_return_amount NUMERIC(14,2), total_cost_amount NUMERIC(14,2), branch_id INTEGER,
    return_status VARCHAR(20) DEFAULT 'ACTIVE', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE purchases (
    id INTEGER PRIMARY KEY, supplier_id INTEGER, supplier_name TEXT, purchase_date DATE, payment_date DATE, payment_mode TEXT,
    paid_amount NUMERIC(14,2), purchase_status TEXT, purchase_bill_status TEXT, branch_id INTEGER, gross_amount NUMERIC(14,2),
    total_amount NUMERIC(14,2), net_payable NUMERIC(14,2), rebate_amount NUMERIC(14,2), mandi_tax_amount NUMERIC(14,2),
    freight_charges NUMERIC(14,2), labour_charges NUMERIC(14,2), other_charges NUMERIC(14,2), bill_number TEXT,
    payment_reference_number TEXT, payment_timing TEXT, remarks TEXT, purchase_type TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE purchase_items (id INTEGER PRIMARY KEY, purchase_id INTEGER, product_id INTEGER, quantity NUMERIC(14,3), lot_name TEXT, purchase_rate NUMERIC(14,2), basic_amount NUMERIC(14,2));
  -- A party ledger lists what each bill was for, so it reads the return's items too.
  CREATE TABLE sale_return_items (id SERIAL PRIMARY KEY, sale_return_id INTEGER, product_id INTEGER, return_quantity NUMERIC(14,3), selling_rate NUMERIC(14,2), return_amount NUMERIC(14,2));
  CREATE TABLE party_links (
    id SERIAL PRIMARY KEY, company_id INTEGER NOT NULL, customer_id INTEGER NOT NULL REFERENCES customers(id),
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id), created_by INTEGER, created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    unlinked_at TIMESTAMPTZ, unlinked_by INTEGER
  );
  CREATE UNIQUE INDEX party_links_active_customer_uidx ON party_links (customer_id) WHERE unlinked_at IS NULL;
  CREATE UNIQUE INDEX party_links_active_supplier_uidx ON party_links (supplier_id) WHERE unlinked_at IS NULL;
  CREATE TABLE customer_payments (
    id SERIAL PRIMARY KEY, customer_id INTEGER, payment_amount NUMERIC(14,2) CHECK (payment_amount > 0), payment_date DATE,
    payment_mode TEXT, reference_number TEXT, remarks TEXT, cancelled BOOLEAN DEFAULT FALSE, cancelled_by INTEGER,
    cancelled_at TIMESTAMP, cancellation_reason TEXT, branch_id INTEGER, created_by INTEGER, edited_by INTEGER,
    edited_at TIMESTAMP, edit_reason TEXT, party_link_id INTEGER REFERENCES party_links(id), set_off_ref VARCHAR(64),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE customer_payment_audit (
    id SERIAL PRIMARY KEY, customer_payment_id INTEGER, action TEXT, old_value JSONB, new_value JSONB, reason TEXT, edited_by INTEGER
  );
  CREATE TABLE supplier_payments (
    id SERIAL PRIMARY KEY, supplier_id INTEGER, payment_date DATE, payment_amount NUMERIC(14,2), rebate_amount NUMERIC(14,2) DEFAULT 0,
    payment_mode TEXT, reference_number TEXT, remarks TEXT, cancelled BOOLEAN DEFAULT FALSE, cancelled_by INTEGER,
    cancelled_at TIMESTAMP, cancellation_reason TEXT, branch_id INTEGER, created_by INTEGER, edited_by INTEGER,
    edited_at TIMESTAMP, edit_reason TEXT, purchase_id INTEGER, rebate_days INTEGER, rebate_percent NUMERIC(6,3),
    rebate_rule_name TEXT, party_link_id INTEGER REFERENCES party_links(id), set_off_ref VARCHAR(64),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE supplier_payment_audit (
    id SERIAL PRIMARY KEY, supplier_payment_id INTEGER, action TEXT, old_value JSONB, new_value JSONB, reason TEXT, edited_by INTEGER
  );
  CREATE TABLE expenses (
    id SERIAL PRIMARY KEY, expense_date DATE, category TEXT, amount NUMERIC(14,2), payment_mode TEXT, reference_number TEXT,
    vendor_name TEXT, paid_to TEXT, remarks TEXT, branch_id INTEGER, active BOOLEAN DEFAULT TRUE, status TEXT DEFAULT 'ACTIVE',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE waste_entries (
    id SERIAL PRIMARY KEY, product_id INTEGER, waste_date DATE, quantity NUMERIC(14,3), cost_amount NUMERIC(14,2) DEFAULT 0, branch_id INTEGER,
    -- Migration 036, as on contra_entries.cancelled above: a cancelled waste entry is excluded
    -- from every total, so the queries this fixture feeds name the column.
    waste_status TEXT DEFAULT 'ACTIVE'
  );
  -- Capital, drawings, loans and deposits (migration 039): the cash book reads these too.
  CREATE TABLE capital_entries (
    id SERIAL PRIMARY KEY, entry_date DATE, entry_type VARCHAR(30), amount NUMERIC(14,2) DEFAULT 0,
    interest_amount NUMERIC(14,2) DEFAULT 0, payment_mode VARCHAR(20), party_name TEXT,
    reference_number TEXT, remarks TEXT, branch_id INTEGER,
    entry_status VARCHAR(20) DEFAULT 'ACTIVE', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE contra_entries (
    id SERIAL PRIMARY KEY, contra_date DATE, contra_type TEXT, amount NUMERIC(14,2), cash_account TEXT, bank_account TEXT,
    reference_number TEXT, remarks TEXT, branch_id INTEGER, cancelled BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  INSERT INTO branches VALUES (1, 1, TRUE), (2, 1, TRUE), (3, 2, TRUE);
  INSERT INTO customers (id, customer_name, system_account, company_id) VALUES (1, 'Walk-in Customer', TRUE, NULL);
  INSERT INTO customers (id, customer_name, mobile_number, company_id) VALUES (5, 'Ravi', '9000000001', 1), (6, 'Mohan', '9000000002', 1);
  INSERT INTO customers (id, customer_name, company_id) VALUES (8, 'Other Co', 2);
  INSERT INTO suppliers (id, supplier_name, firm_name, company_id) VALUES (40, 'Ravi Traders', 'Ravi & Sons', 1), (42, 'Second Mandi', NULL, 1);
  INSERT INTO suppliers (id, supplier_name, company_id) VALUES (41, 'Elsewhere Ltd', 2);

  -- Ravi bought 1000 on credit on the 1st and paid 100 cash on the 3rd: he owes us 900.
  INSERT INTO sales (id, invoice_no, customer_id, customer_name, customer_mobile, sale_date, total_amount, total_cost, profit, payment_mode, branch_id, created_at)
    VALUES (200, 'FZ-200', 5, 'Ravi', '9000000001', '2026-11-01', 1000, 600, 400, 'CREDIT', 1, '2026-11-01 10:00');
  INSERT INTO customer_payments (customer_id, payment_amount, payment_date, payment_mode, branch_id, created_at)
    VALUES (5, 100, '2026-11-03', 'CASH', 1, '2026-11-03 10:00');
  -- Ravi & Sons sold us 600 of stock on credit on the 2nd: we owe them 600.
  INSERT INTO purchases (id, supplier_id, supplier_name, purchase_date, paid_amount, purchase_status, purchase_bill_status, branch_id,
    gross_amount, total_amount, net_payable, rebate_amount, purchase_type, created_at)
    VALUES (300, 40, 'Ravi Traders', '2026-11-02', 0, 'ACTIVE', 'BILL_COMPLETED', 1, 600, 600, 600, 0, 'CREDIT', '2026-11-02 10:00');
`;

const PERMISSION_SQL = /FROM\s+users\s+u\s+JOIN\s+roles\s+r/i;
const userRow = (role) => ({ id: 7, full_name: "Rig", username: "rig", branch_id: 1, role_name: role, permissions: {} });

const withDatabase = async (run, { role = "Owner" } = {}) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(SCHEMA);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    if (/SELECT session_revocation_version FROM users WHERE id = \$1 AND active IS DISTINCT FROM FALSE/i.test(sql.replace(/\s+/g, " "))) {
      return { rows: [{ session_revocation_version: 0 }], rowCount: 1 };
    }
    if (PERMISSION_SQL.test(sql)) return { rows: [userRow(role)], rowCount: 1 };
    const result = await db.query(sql, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  setConnectionResponder(() => ({ query, release: () => {} }));
  try {
    return await run({ db });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

const call = async (method, url, body) => probe(app, method, url, headers, body);
const ok = async (method, url, body, status = 200) => {
  const response = await call(method, url, body);
  assert.equal(response.status, status, `${method} ${url}: ${JSON.stringify(response.body)}`);
  return response.body;
};
const accountRow = (rows, key) => rows.find((row) => row.account_key === key);

test("link, settle, the combined line and ledger, and cancel: gross totals stay gross and cash never moves", async () => {
  await withDatabase(async ({ db }) => {
    const before = await ok("GET", "/accounts/outstanding");
    assert.equal(before.totalReceivable, 900);
    assert.equal(before.totalPayable, 600);
    const cashBefore = await ok("GET", "/reports/cash-book?date_from=2026-11-01&date_to=2026-11-30");
    const sheetBefore = await ok("GET", "/reports/balance-sheet?as_at=2026-11-30");

    const link = await ok("POST", "/accounts/party-links", { customer_id: 5, supplier_id: 40 }, 201);
    assert.equal(link.company_id, 1, "the link is the session's company");
    assert.equal(link.party_account_key, `PARTY-${link.id}`);

    const accounts = await ok("GET", "/accounts");
    const customer = accountRow(accounts, "CUSTOMER-5");
    const supplier = accountRow(accounts, "SUPPLIER-40");
    assert.equal(customer.party_link_id, link.id);
    assert.equal(customer.linked_account_key, "SUPPLIER-40");
    assert.equal(supplier.linked_account_key, "CUSTOMER-5");
    assert.equal(customer.party_net, 300, "they owe us 900, we owe them 600");
    assert.equal(supplier.party_net, 300);
    assert.equal(customer.receivable_balance, 900, "each row keeps its own gross balance");
    assert.equal(supplier.payable_balance, 600);
    assert.equal(accountRow(accounts, "CUSTOMER-6").party_link_id, null);

    const tooMuch = await call("POST", `/accounts/party-links/${link.id}/settle`, { amount: 600.01, date: "2026-11-05" });
    assert.equal(tooMuch.status, 409);
    assert.equal(tooMuch.body.code, "SET_OFF_TOO_LARGE");
    assert.equal(tooMuch.body.set_off_limit, 600);
    assert.equal((await call("POST", `/accounts/party-links/${link.id}/settle`, { amount: 0, date: "2026-11-05" })).status, 400);
    assert.equal((await call("POST", `/accounts/party-links/${link.id}/settle`, { amount: 10, date: "2999-01-01" })).body.code, "INVALID_SET_OFF_DATE");

    const settled = await ok("POST", `/accounts/party-links/${link.id}/settle`, { amount: 600, date: "2026-11-05", note: "Month end" }, 201);
    assert.equal(settled.amount, 600);
    assert.equal(settled.receivable_after, 300);
    assert.equal(settled.payable_after, 0);
    assert.equal(settled.customer_payment.payment_mode, "SET_OFF");
    assert.equal(settled.supplier_payment.payment_mode, "SET_OFF");
    assert.equal(Number(settled.supplier_payment.rebate_amount), 0, "no rebate on a set-off");
    assert.equal(settled.customer_payment.set_off_ref, settled.supplier_payment.set_off_ref);
    assert.equal(settled.customer_payment.party_link_id, link.id);
    assert.equal(settled.customer_payment.branch_id, 1, "at the signed-in branch");

    // Nothing more can be set off: we owe them nothing now.
    assert.equal((await call("POST", `/accounts/party-links/${link.id}/settle`, { amount: 1, date: "2026-11-05" })).body.code, "NOTHING_TO_SET_OFF");

    const after = await ok("GET", "/accounts/outstanding");
    assert.equal(after.totalReceivable, 300, "gross: the customer's own balance");
    assert.equal(after.totalPayable, 0, "gross: the supplier's own balance");

    // Cash and bank do not move, and no cash-book row is a set-off.
    const cashAfter = await ok("GET", "/reports/cash-book?date_from=2026-11-01&date_to=2026-11-30");
    assert.equal(cashAfter.closing_cash, cashBefore.closing_cash);
    assert.equal(cashAfter.closing_bank, cashBefore.closing_bank);
    assert.equal(JSON.stringify(cashAfter).includes("SET_OFF"), false);
    const sheetAfter = await ok("GET", "/reports/balance-sheet?as_at=2026-11-30");
    assert.equal(sheetAfter.cash, sheetBefore.cash);
    assert.equal(sheetAfter.bank, sheetBefore.bank);
    assert.equal(sheetAfter.customerReceivable, sheetBefore.customerReceivable - 600);
    assert.equal(sheetAfter.supplierPayable, sheetBefore.supplierPayable - 600);
    assert.equal(sheetAfter.netPosition, sheetBefore.netPosition, "both sides came down together");

    // The combined ledger ends on the combined figure, each row saying its side.
    const ledger = await ok("GET", `/accounts/ledger?account_key=PARTY-${link.id}`);
    assert.equal(ledger.account.account_name, "Ravi & Sons");
    assert.equal(ledger.account.receivable_balance, 300);
    assert.equal(ledger.account.payable_balance, 0);
    assert.equal(ledger.account.party_net, 300);
    assert.deepEqual(ledger.ledger.map((row) => [row.date, row.transaction_type, row.side_label, row.balance]), [
      ["2026-11-01", "Sale", "Sale/Receipt", 1000],
      ["2026-11-02", "Purchase", "Purchase/Payment", 400],
      ["2026-11-03", "Customer Payment", "Sale/Receipt", 300],
      ["2026-11-05", "Set-off", "Sale/Receipt", -300],
      ["2026-11-05", "Set-off", "Purchase/Payment", 300],
    ]);
    assert.equal((await ok("GET", "/accounts/ledger?account_key=PARTY-999")).account, null);

    // Neither half can be edited; cancelling one cancels both, and the balances come back.
    const edit = await call("PUT", `/accounts/payments/CUSTOMER-${settled.customer_payment.id}`, {
      account_key: "CUSTOMER-5", payment_amount: 10, payment_mode: "CASH", reason: "typo",
    });
    assert.equal(edit.status, 409);
    assert.equal(edit.body.code, "SET_OFF_LOCKED");
    const cancelled = await ok("POST", `/supplier-payments/${settled.supplier_payment.id}/cancel`, { reason: "Wrong amount" });
    assert.equal(cancelled.set_off_cancelled.customer.length, 1);
    assert.equal(cancelled.set_off_cancelled.supplier.length, 1);
    const flags = await db.query("SELECT cancelled FROM customer_payments WHERE set_off_ref = $1 UNION ALL SELECT cancelled FROM supplier_payments WHERE set_off_ref = $1", [settled.set_off_ref]);
    assert.deepEqual(flags.rows.map((row) => row.cancelled), [true, true]);
    const audits = await db.query("SELECT COUNT(*)::INT AS n FROM customer_payment_audit WHERE action = 'CANCEL'");
    assert.equal(audits.rows[0].n, 1, "the other half has its own audit row");
    const restored = await ok("GET", "/accounts/outstanding");
    assert.equal(restored.totalReceivable, 900);
    assert.equal(restored.totalPayable, 600);

    // Unlink keeps the row.
    await ok("DELETE", `/accounts/party-links/${link.id}`);
    const kept = await db.query("SELECT unlinked_at, unlinked_by FROM party_links WHERE id = $1", [link.id]);
    assert.ok(kept.rows[0].unlinked_at);
    assert.equal(kept.rows[0].unlinked_by, 7);
    assert.equal((await call("POST", `/accounts/party-links/${link.id}/settle`, { amount: 1, date: "2026-11-05" })).status, 404);
    assert.equal(accountRow(await ok("GET", "/accounts"), "CUSTOMER-5").party_link_id, null);
    // ...and either account can be linked again.
    await ok("POST", "/accounts/party-links", { customer_id: 5, supplier_id: 42 }, 201);
  });
});

test("linking refuses the Walk-in customer, another company's account, and a second link", async () => {
  await withDatabase(async () => {
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 1, supplier_id: 40 })).body.code, "SYSTEM_ACCOUNT_NOT_LINKABLE");
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 8, supplier_id: 40 })).status, 404);
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 5, supplier_id: 41 })).status, 404);
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 5 })).status, 400);
    await ok("POST", "/accounts/party-links", { customer_id: 5, supplier_id: 40 }, 201);
    const again = await call("POST", "/accounts/party-links", { customer_id: 5, supplier_id: 42 });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "PARTY_ALREADY_LINKED");
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 6, supplier_id: 40 })).status, 409);
  });
});

test("only the Owner or an Admin links, unlinks or settles", async () => {
  await withDatabase(async ({ db }) => {
    await db.query("INSERT INTO party_links (company_id, customer_id, supplier_id) VALUES (1, 5, 40)");
    assert.equal((await call("POST", "/accounts/party-links", { customer_id: 6, supplier_id: 42 })).status, 403);
    assert.equal((await call("DELETE", "/accounts/party-links/1")).status, 403);
    assert.equal((await call("POST", "/accounts/party-links/1/settle", { amount: 10, date: "2026-11-05" })).status, 403);
    const written = await db.query("SELECT (SELECT COUNT(*) FROM customer_payments)::INT AS receipts, (SELECT COUNT(*) FROM party_links WHERE unlinked_at IS NULL)::INT AS links");
    assert.deepEqual(written.rows[0], { receipts: 1, links: 1 }, "nothing was written");
  }, { role: "Cashier" });
});

test("cancelling a set-off reverses the one voucher, never the two halves", () => {
  // Reversing the halves through the receipt and supplier-payment doors posted nothing at all
  // (SET_OFF is refused there), so a cancelled set-off used to leave its entry standing.
  const helper = code.slice(code.indexOf("const reverseSetOffPairEntries"));
  const body = helper.slice(0, helper.indexOf("\n};"));
  assert.match(body, /reverseSetOffEntry\(client, \{/);
  assert.doesNotMatch(body, /reverseSupplierPaymentEntry/, "a half is not the document");
  assert.doesNotMatch(body, /reverseCustomerReceiptEntry/, "a half is not the document");
  assert.match(body, /set_off_ref/, "it is keyed by the ref the two halves share");
  // Every cancel path goes through it -- there are three, and one used to inline the loops.
  const callers = code.match(/reverseSetOffPairEntries\(client, \{/g) || [];
  assert.equal(callers.length, 3, `expected the three cancel paths, saw ${callers.length}`);
});
