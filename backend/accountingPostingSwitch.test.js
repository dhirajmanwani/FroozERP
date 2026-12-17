"use strict";

/**
 * The posting switch -- the one control that decides whether the shop's documents reach the books.
 *
 * Everything else in this track is reversible by not looking at a report. This is not: the moment
 * it is on, every bill, purchase and payment writes a journal entry inside its own transaction, and
 * a failed posting takes the document down with it. So every claim made about it is checked by
 * running it against the real schema in PGlite, never by reading the handler:
 *
 *   - the Owner alone may change it, and a manager who may read reports may still only read it;
 *   - a reason is required, because "when did the books start" is the first question anybody
 *     reading them asks and the answer must be in the shop's own records;
 *   - every change writes a `financial_audit_log` row with who, what it was, and what it became;
 *   - switching it on posts nothing by itself -- it decides what happens to the NEXT document, and
 *     history is a separate, reviewable replay;
 *   - switching it off again is the rollback, and leaves every entry already posted exactly where
 *     it is, because a posted entry is never deleted and a gap is the honest record of a period
 *     when posting was off;
 *   - and the read says how much of the shop's own history the journal is still missing, so
 *     nobody turns it on believing the books already cover the year.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  loadServerApp,
  setQueryResponder,
  clearQueryResponder,
  setConnectionResponder,
  clearConnectionResponder,
} = require("./routeAuthCoverage");

loadServerApp();
const server = require("./server");

const SOURCE = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

const bootstrapStatements = () => {
  const opener = "await pool.query(`";
  const start = SOURCE.indexOf(opener, SOURCE.indexOf("const initializeDatabase = async")) + opener.length;
  const end = SOURCE.indexOf("`);", start);
  const sql = SOURCE.slice(start, end)
    .replace(/\$\{backupDirectory[^}]*\}/, "/tmp/froozerp-test-backups")
    .replace(/\$\{hashPasswordSync\("owner123"\)\}/, "scrypt$not-a-real-hash");
  assert.ok(!sql.includes("${"), "the bootstrap gained an interpolation this rig does not fill");
  const { migrationFiles } = require("../scripts/run-cloud-migrations.js");
  return [sql, ...migrationFiles.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))];
};
const BOOTSTRAP = bootstrapStatements();

/** An Owner and a Manager who may read reports, and one bill the journal has never seen. */
const SEED = `
  UPDATE branches SET company_id = 1;
  INSERT INTO users (id, full_name, username, password_hash, role_id, branch_id, active)
  SELECT 2, 'Manager', 'manager', 'scrypt$not-a-real-hash', r.id, 1, TRUE
  FROM roles r WHERE r.role_name = 'Manager';
  INSERT INTO sales (id, invoice_no, total_amount, total_cost, profit, payment_mode, sale_date,
                     sale_status, company_id, branch_id, created_by)
  VALUES (900, '171226-001', 500, 300, 200, 'CASH', '2026-12-17', 'COMPLETED', 1, 1, 1);
`;

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  for (const statement of BOOTSTRAP) await db.exec(statement);
  await db.exec(SEED);
  const query = async (text, values) => {
    const sql = String(typeof text === "object" && text ? text.text : text || "");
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

const call = async (handler, { body = {}, userId = 1 } = {}) => {
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };
  await handler({
    auth: { userId, branchId: 1, companyId: 1 },
    body,
    params: {},
    query: {},
    headers: {},
  }, res);
  return { status: statusCode, body: payload };
};

const auditRows = async (db) =>
  (await db.query("SELECT action, actor_id, reason, detail FROM financial_audit_log ORDER BY id")).rows;

test("the books start switched off, and the read says how much history the journal is missing", async () => {
  await withDatabase(async () => {
    const read = await call(server.readAccountingSettingsHandler);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.postingEnabled, false, "posting must ship off");
    assert.equal(read.body.entryCount, 0);
    // The one bill the shop has, and the journal has never seen it.
    assert.equal(read.body.billsNotInLedger, 1);
    assert.match(read.body.note, /not the shop's books yet/);
  });
});

test("the Owner can switch the books on, and it is recorded with who and why", async () => {
  await withDatabase(async ({ db }) => {
    const on = await call(server.setPostingEnabledHandler, {
      body: { enabled: true, reason: "Replay checked against the reports, figures agree" },
    });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.postingEnabled, true);
    assert.equal(on.body.changed, true);
    assert.ok(on.body.postingEnabledAt, "when it was turned on is part of the record");

    const audit = await auditRows(db);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, "POSTING_ENABLED");
    assert.equal(audit[0].actor_id, 1);
    assert.match(audit[0].reason, /figures agree/);
    assert.deepEqual(audit[0].detail.was, false);
    assert.deepEqual(audit[0].detail.now, true);

    const read = await call(server.readAccountingSettingsHandler);
    assert.equal(read.body.postingEnabled, true);
    assert.match(read.body.note, /come from the journal/);
  });
});

test("switching it on posts nothing by itself", async () => {
  await withDatabase(async ({ db }) => {
    await call(server.setPostingEnabledHandler, { body: { enabled: true, reason: "Go" } });
    const entries = await db.query("SELECT COUNT(*)::INTEGER AS count FROM journal_entries");
    assert.equal(Number(entries.rows[0].count), 0, "the switch decides what happens next, it is not a backfill");
    // And the bill written before the switch is still outside the books, which is the figure that
    // tells the owner a replay is still owed.
    const read = await call(server.readAccountingSettingsHandler);
    assert.equal(read.body.billsNotInLedger, 1);
  });
});

test("switching it off again leaves every posted entry exactly where it is", async () => {
  await withDatabase(async ({ db }) => {
    await call(server.setPostingEnabledHandler, { body: { enabled: true, reason: "On" } });
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO accounting_periods (company_id, financial_year, period_code, start_date, end_date, status)
       VALUES (1, '2026-2027', '2026-12', '2026-12-01', '2026-12-31', 'OPEN')`
    );
    await db.query(
      `INSERT INTO journal_entries (voucher_no, voucher_type, transaction_date, posting_date,
         accounting_period_id, source_module, source_ref, source_event, company_id, branch_id,
         total_debit_paise, total_credit_paise)
       SELECT '2026-12/00001', 'SALES', '2026-12-17', '2026-12-17', id, 'sales', '900', 'CREATE', 1, 1,
              50000, 50000
       FROM accounting_periods WHERE period_code = '2026-12'`
    );
    await db.query(
      `INSERT INTO journal_entry_lines (entry_id, line_no, ledger_account_id, debit_paise, credit_paise)
       SELECT (SELECT id FROM journal_entries LIMIT 1), 1, id, 50000, 0
       FROM ledger_accounts WHERE system_key = 'CASH_IN_HAND'
       UNION ALL
       SELECT (SELECT id FROM journal_entries LIMIT 1), 2, id, 0, 50000
       FROM ledger_accounts WHERE system_key = 'SALES'`
    );
    await db.query("COMMIT");

    const off = await call(server.setPostingEnabledHandler, {
      body: { enabled: false, reason: "Figures do not agree, stopping until it is looked at" },
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.postingEnabled, false);
    assert.equal(off.body.changed, true);

    const entries = await db.query("SELECT COUNT(*)::INTEGER AS count FROM journal_entries");
    assert.equal(Number(entries.rows[0].count), 1, "a posted entry is never deleted, not even by the switch");

    const audit = await auditRows(db);
    assert.deepEqual(audit.map((row) => row.action), ["POSTING_ENABLED", "POSTING_DISABLED"]);
    assert.equal(audit[1].detail.was, true);
    assert.equal(audit[1].detail.now, false);
  });
});

test("a reason is required, and without one nothing changes", async () => {
  await withDatabase(async ({ db }) => {
    const refused = await call(server.setPostingEnabledHandler, { body: { enabled: true } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /Say why/);

    const blank = await call(server.setPostingEnabledHandler, { body: { enabled: true, reason: "   " } });
    assert.equal(blank.status, 400);

    const settings = await db.query("SELECT posting_enabled FROM accounting_settings");
    for (const row of settings.rows) assert.equal(row.posting_enabled, false);
    assert.equal((await auditRows(db)).length, 0, "a refusal is not a change and writes no audit row");
  });
});

test("only the Owner may change it, and a refusal changes nothing", async () => {
  await withDatabase(async ({ db }) => {
    const refused = await call(server.setPostingEnabledHandler, {
      body: { enabled: true, reason: "I think it is fine" },
      userId: 2,
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "OWNER_ONLY");

    const settings = await db.query("SELECT posting_enabled FROM accounting_settings");
    for (const row of settings.rows) assert.equal(row.posting_enabled, false);
    assert.equal((await auditRows(db)).length, 0);
  });
});

test("switching it on twice keeps the first time it was turned on", async () => {
  await withDatabase(async () => {
    const first = await call(server.setPostingEnabledHandler, { body: { enabled: true, reason: "On" } });
    const again = await call(server.setPostingEnabledHandler, { body: { enabled: true, reason: "On again" } });
    assert.equal(again.body.postingEnabled, true);
    assert.equal(again.body.changed, false, "nothing changed, and the reply says so");
    assert.equal(
      new Date(again.body.postingEnabledAt).getTime(),
      new Date(first.body.postingEnabledAt).getTime(),
      "the books began when they began"
    );
  });
});

test("the date the books begin on can be set, and is kept when the switch is touched again", async () => {
  await withDatabase(async () => {
    const on = await call(server.setPostingEnabledHandler, {
      body: { enabled: true, reason: "On", books_start_date: "2026-04-01" },
    });
    assert.equal(on.body.booksStartDate, "2026-04-01");
    const off = await call(server.setPostingEnabledHandler, { body: { enabled: false, reason: "Off" } });
    assert.equal(off.body.booksStartDate, "2026-04-01", "turning it off does not forget when the books began");
  });
});

test("a replay shows up in the read, with what it saw", async () => {
  await withDatabase(async ({ db }) => {
    await db.query(
      `INSERT INTO ledger_backfill_batches (company_id, status, from_date, to_date, document_counts, unexplained, finished_at)
       VALUES (1, 'COMPLETED', '2026-11-01', '2026-11-30',
               '[{"key":"sales","posted":12}]'::jsonb,
               '[{"key":"stockTransfers","count":0}]'::jsonb,
               CURRENT_TIMESTAMP)`
    );
    const read = await call(server.readAccountingSettingsHandler);
    assert.equal(read.body.replays.length, 1);
    assert.equal(read.body.replays[0].status, "COMPLETED");
    assert.equal(read.body.replays[0].fromDate, "2026-11-01");
    assert.equal(read.body.replays[0].documentCounts[0].posted, 12);
    assert.equal(read.body.replays[0].unexplained[0].count, 0);
  });
});
