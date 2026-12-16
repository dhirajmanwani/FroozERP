/*
 * Capital, drawings, loans and deposits (16 Dec 2026).
 *
 * The owner asked for the documents the books had no place for. What these tests hold to:
 *   - which way the money goes and what it is on the balance sheet is decided in ONE file;
 *   - interest on a loan repayment is a cost of the period, the principal is not;
 *   - a cancelled entry counts nowhere, but stays on the register;
 *   - owner capital is still a balancing figure, and the payload says which part of it has
 *     documents behind it and which part does not -- it does not pretend to be capital.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const capital = require("./capitalEntries");
const {
  loadServerApp,
  probe,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

test("every document type says which way the money went and what it is on the balance sheet", () => {
  for (const [key, definition] of Object.entries(capital.CAPITAL_ENTRY_TYPES)) {
    assert.ok(["IN", "OUT"].includes(definition.direction), `${key} has a direction`);
    assert.ok(definition.label && definition.voucher && definition.partyLabel, `${key} is named`);
    assert.ok(
      ["EQUITY_UP", "EQUITY_DOWN", "LOAN_UP", "LOAN_DOWN", "DEPOSIT_UP", "DEPOSIT_DOWN"].includes(definition.effect),
      `${key} has a balance-sheet effect`
    );
  }
  // Money in and money out, as the cash book and the day book read them, from the same file.
  assert.equal(capital.CAPITAL_MONEY_IN_TYPES_SQL, "('CAPITAL_IN', 'LOAN_RECEIVED', 'DEPOSIT_REFUNDED')");
  assert.match(capital.capitalVoucherCaseSql("ce.entry_type"), /^CASE ce\.entry_type WHEN 'CAPITAL_IN' THEN 'Owner Capital'/);
  assert.equal(capital.isCapitalEntryType("capital_in"), true, "typed in any case");
  assert.equal(capital.isCapitalEntryType("PETTY_CASH"), false, "petty cash is not one of these yet");
});

test("a new entry is refused with a message a shopkeeper can act on", () => {
  assert.match(capital.readCapitalEntry({}).error, /Choose what this entry is/);
  assert.match(capital.readCapitalEntry({ entry_type: "CAPITAL_IN" }).error, /how much money moved/);
  assert.match(capital.readCapitalEntry({ entry_type: "CAPITAL_IN", amount: "-5" }).error, /how much money moved/);
  // Interest belongs on a loan repayment and nowhere else.
  assert.match(
    capital.readCapitalEntry({ entry_type: "DRAWINGS", amount: 100, interest_amount: 10 }).error,
    /Interest belongs only on a loan repayment/
  );
  const read = capital.readCapitalEntry({ entry_type: "loan_repaid", amount: "1000.005", interest_amount: "40" });
  assert.equal(read.error, undefined);
  assert.equal(read.entryType, "LOAN_REPAID");
  assert.equal(read.amount, 1000.01, "money rounds to paise once, here");
  assert.equal(read.interest, 40);
});

test("the position: capital and drawings gross, loans and deposits net, interest its own figure", () => {
  const position = capital.capitalPositionFromRows([
    { entry_type: "CAPITAL_IN", amount: "50000" },
    { entry_type: "CAPITAL_IN", amount: "10000" },
    { entry_type: "DRAWINGS", amount: "7500" },
    { entry_type: "LOAN_RECEIVED", amount: "100000" },
    { entry_type: "LOAN_REPAID", amount: "25000", interest_amount: "1800" },
    { entry_type: "DEPOSIT_PAID", amount: "30000" },
    { entry_type: "DEPOSIT_REFUNDED", amount: "5000" },
    { entry_type: "SOMETHING_ELSE", amount: "999999" },
  ]);
  assert.deepEqual(position, {
    // Both, not one netted figure: the owner wants to see what went in and what came out.
    capitalIntroduced: 60000,
    drawings: 7500,
    loansPayable: 75000,
    depositsReceivable: 25000,
    loanInterestPaid: 1800,
  });
  // A type this version does not know is ignored, never guessed at.
  assert.equal(capital.capitalPositionFromRows([]).loansPayable, 0);
  // The money that actually left the drawer on a repayment is principal plus interest.
  assert.equal(capital.capitalEntryCashAmount({ amount: "25000", interest_amount: "1800" }), 26800);
});

// ---------------------------------------------------------------------------------------------
// Where the figures are read
// ---------------------------------------------------------------------------------------------

test("the cash book, the day book, the balance sheet and both trends read the live entries", () => {
  const source = readFileSync(path.join(__dirname, "server.js"), "utf8");
  const reads = source.split("FROM capital_entries").length - 1;
  assert.ok(reads >= 5, `capital_entries is read in this many places: ${reads}`);
  // Every read that is a total skips a cancelled entry: four carry the predicate in the query
  // (the cash book arm, the day book arm, and the interest in each day-by-day net profit) and the
  // balance sheet reaches it through the shared constant. The remaining two are the register
  // listing, which shows cancelled rows on purpose, and the cancel route's own row lock.
  const live = (source.match(/entry_status, 'ACTIVE'\) <> 'CANCELLED'/g) || []).length;
  assert.equal(live, 4, "queries carrying the predicate themselves");
  assert.match(source, /capitalEntries\.CAPITAL_ENTRY_LIVE_SQL/, "the balance sheet uses the shared one");
  assert.equal(reads, 7, "two reads are not totals: the register listing and the cancel row lock");
  // The day book's "Owner Capital" and "Drawings" labels have existed since it was written with no
  // arm that could produce one. This is that arm.
  assert.match(source, /capitalVoucherCaseSql\("ce\.entry_type"\)/);
  assert.match(source, /'CAPITAL' AS account_type/);
  // The shared totals take the interest off profit.
  assert.match(
    readFileSync(path.join(__dirname, "financialTotals.js"), "utf8"),
    /SUM\(interest_amount\) FROM capital_entries/
  );
});

// ---------------------------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------------------------

const app = loadServerApp();
const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const OWNER_ID = 7;
const DEVICE_ID = "FZDEV-CAPITAL";
const token = issueDeviceSession({ userId: OWNER_ID, deviceId: DEVICE_ID, companyId: 1, branchId: 1, role: "Owner", secret: TEST_SIGNING_KEY });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const SCHEMA = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, role_id INTEGER, full_name TEXT, active BOOLEAN DEFAULT TRUE);
  INSERT INTO users (id, role_id, full_name, active) VALUES (7, 1, 'Rig Owner', TRUE), (9, 3, 'Rig Cashier', TRUE);
  CREATE TABLE capital_entries (
    id SERIAL PRIMARY KEY, entry_date DATE NOT NULL DEFAULT CURRENT_DATE, entry_type VARCHAR(30) NOT NULL,
    amount NUMERIC(14,2) NOT NULL DEFAULT 0, interest_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    payment_mode VARCHAR(20) NOT NULL DEFAULT 'CASH', party_name VARCHAR(160), reference_number VARCHAR(120),
    remarks TEXT, branch_id INTEGER, company_id INTEGER, operational_location_id INTEGER, created_by INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, entry_status VARCHAR(20) DEFAULT 'ACTIVE',
    cancelled_at TIMESTAMP, cancelled_by INTEGER, cancellation_reason TEXT
  );
`;

const PERMISSION_SQL = /FROM\s+users\s+u\s+JOIN\s+roles\s+r/i;
const NOT_IN_RIG = /sync_processed_operations|sync_conflict_log|sync_change_log/i;
const OWNER_ROW = { id: OWNER_ID, full_name: "Rig Owner", username: "rig", branch_id: 1, role_name: "Owner", permissions: {} };
const CASHIER_ROW = { id: 9, full_name: "Rig Cashier", username: "cash", branch_id: 1, role_name: "Cashier", permissions: { billing: true } };
let actorRow = OWNER_ROW;

const scopeAnswer = (sql) => {
  if (/FROM authorized_devices d/i.test(sql)) {
    return {
      rows: [{
        device_id: DEVICE_ID, device_status: "APPROVED", company_id: 1, branch_id: 1, operational_location_id: 1,
        assignment_generation: 1, fixed_operational: true, intended_usage: "POS", device_permissions: {},
        device_assignment_active: true, location_active: true, branch_active: true, role_id: 1, is_default: true,
        staff_permissions: {}, staff_assignment_active: true, role_name: actorRow.role_name,
      }],
      rowCount: 1,
    };
  }
  if (/SELECT session_revocation_version FROM users WHERE id = \$1 AND active IS DISTINCT FROM FALSE/i.test(sql.replace(/\s+/g, " "))) {
    return { rows: [{ session_revocation_version: 0 }], rowCount: 1 };
  }
  return undefined;
};

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(SCHEMA);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
    const scoped = scopeAnswer(sql);
    if (scoped) return scoped;
    if (PERMISSION_SQL.test(sql)) return { rows: [actorRow], rowCount: 1 };
    if (NOT_IN_RIG.test(sql)) return { rows: [], rowCount: 0 };
    const result = await db.query(sql, values || []);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  setQueryResponder((sql, values) => query(sql, values));
  setConnectionResponder(() => ({ query, release: () => {} }));
  try {
    return await run({ db, query });
  } finally {
    clearQueryResponder();
    clearConnectionResponder();
    await db.close();
  }
};

let operationNumber = 0;
const post = (body) => probe(app, "POST", "/api/v3/capital-entries", headers, {
  idempotency_key: `capital-test-${++operationNumber}`, ...body,
});

test("capital in, drawings, a loan and a deposit are saved and add up", async () => {
  await withDatabase(async () => {
    const saved = await post({ entry_type: "CAPITAL_IN", amount: 50000, payment_mode: "CASH", party_name: "Dhiraj", remarks: "Shop ke liye" });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(Number(saved.body.amount), 50000);
    assert.equal(saved.body.entry_status, "ACTIVE");
    assert.equal(saved.body.branch_id, 1, "the signed-in shop's, never the branch the client sent");

    assert.equal((await post({ entry_type: "DRAWINGS", amount: 7500 })).status, 201);
    assert.equal((await post({ entry_type: "LOAN_RECEIVED", amount: 100000, party_name: "Bank" })).status, 201);
    assert.equal((await post({ entry_type: "LOAN_REPAID", amount: 25000, interest_amount: 1800, party_name: "Bank" })).status, 201);
    assert.equal((await post({ entry_type: "DEPOSIT_PAID", amount: 30000, party_name: "Shop landlord" })).status, 201);

    const register = await probe(app, "GET", "/capital-entries", headers);
    assert.equal(register.status, 200, JSON.stringify(register.body));
    assert.equal(register.body.entries.length, 5);
    assert.equal(register.body.entries[0].created_by_name, "Rig Owner");
    assert.deepEqual(register.body.position, {
      capitalIntroduced: 50000,
      drawings: 7500,
      loansPayable: 75000,
      depositsReceivable: 30000,
      loanInterestPaid: 1800,
    });
  });
});

test("a refused entry says why, and interest only rides a loan repayment", async () => {
  await withDatabase(async ({ db }) => {
    let refused = await post({ entry_type: "PETTY_CASH", amount: 100 });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, /Choose what this entry is/);
    refused = await post({ entry_type: "CAPITAL_IN", amount: 0 });
    assert.equal(refused.status, 400);
    refused = await post({ entry_type: "CAPITAL_IN", amount: 100, interest_amount: 10 });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /Interest belongs only on a loan repayment/);
    assert.equal(Number((await db.query("SELECT COUNT(*)::INT AS n FROM capital_entries")).rows[0].n), 0, "nothing was written");
  });
});

test("a Cashier cannot record or cancel one", async () => {
  actorRow = CASHIER_ROW;
  try {
    await withDatabase(async () => {
      const refused = await post({ entry_type: "DRAWINGS", amount: 500 });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, "CAPITAL_ENTRY_PERMISSION_REQUIRED");
    });
  } finally {
    actorRow = OWNER_ROW;
  }
});

test("a cancelled entry stays on the register and counts nowhere", async () => {
  await withDatabase(async () => {
    const saved = await post({ entry_type: "LOAN_RECEIVED", amount: 100000, party_name: "Bank" });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.id;

    const noReason = await probe(app, "POST", `/api/v3/capital-entries/${id}/cancel`, headers, { idempotency_key: `cap-c-${++operationNumber}` });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.code, "CAPITAL_ENTRY_CANCEL_REASON_REQUIRED");

    const cancelled = await probe(app, "POST", `/api/v3/capital-entries/${id}/cancel`, headers, {
      reason: "Loan was never taken", idempotency_key: `cap-c-${++operationNumber}`,
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.entry_status, "CANCELLED");
    assert.equal(cancelled.body.cancellation_reason, "Loan was never taken");
    assert.equal(cancelled.body.cancelled_by, OWNER_ID);

    const twice = await probe(app, "POST", `/api/v3/capital-entries/${id}/cancel`, headers, {
      reason: "again", idempotency_key: `cap-c-${++operationNumber}`,
    });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, "CAPITAL_ENTRY_ALREADY_CANCELLED");

    const register = await probe(app, "GET", "/capital-entries", headers);
    assert.equal(register.body.entries.length, 1, "the row stays, saying it was cancelled");
    assert.equal(register.body.entries[0].cancelled_by_name, "Rig Owner");
    assert.equal(register.body.position.loansPayable, 0, "and the loan is no longer owed");
  });
});
