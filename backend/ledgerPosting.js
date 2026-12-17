/*
 * The posting engine: how a document becomes a balanced journal entry.
 *
 * Nothing calls this yet. Phase 2b builds and proves the foundation; Phase 3 adds the call from
 * inside each document's own transaction (docs/accounting-engine-plan.md §4.1 and §5).
 *
 * The rules this file exists to keep, each one answering something the audit found:
 *
 * - **Money is integer paise.** The ledger's columns are BIGINT, so the posting code has to be
 *   integer too. `SUM(debit) = SUM(credit)` is then an exact test, not a tolerance. Rupee
 *   amounts arrive from the operational tables as NUMERIC strings and are converted here, once,
 *   at the boundary.
 * - **An entry is balanced or it does not exist.** This module refuses an unbalanced entry, and
 *   so does a deferred constraint trigger in the database (migration 040) -- belt and braces,
 *   because a test can be skipped and a trigger cannot.
 * - **A document posts once.** `UNIQUE (source_module, source_ref, source_event)` is the guard.
 *   A retried sync push carries the same `operation_id`, so the second attempt finds the entry
 *   already there and returns it instead of posting a second one.
 * - **The past is not restatable.** A posting into a period that is not OPEN is refused. There
 *   is no flag to force it; a closed period is corrected by a reversal in an open one.
 * - **A posted entry is never edited or deleted.** `reverseJournalEntry` writes the opposite
 *   entry and links the two, which is the only correction the engine allows.
 */

const PAISE_IN_RUPEE = 100;

/**
 * Rupees (a number, or the NUMERIC string Postgres returns) to whole paise.
 *
 * `Math.round` on the scaled value, not on the string: 0.1 + 0.2 in doubles is the reason the
 * ledger is integer in the first place, and rounding at this one boundary is what keeps a
 * half-paise from reaching a column that cannot hold it.
 */
const toPaise = (rupees) => {
  const value = Number(rupees);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * PAISE_IN_RUPEE);
};

/** Paise back to rupees, for display only. Never for arithmetic that will be stored. */
const toRupees = (paise) => Number(paise || 0) / PAISE_IN_RUPEE;

/** India's financial year: 1 April to 31 March. 2026-12-16 is in FY 2026-27. */
const financialYearOf = (dateKey) => {
  const text = String(dateKey || "").slice(0, 10);
  const [year, month] = text.split("-").map((part) => Number(part));
  if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
  const startYear = month >= 4 ? year : year - 1;
  return {
    label: `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`,
    startDate: `${startYear}-04-01`,
    endDate: `${startYear + 1}-03-31`,
  };
};

/** The month-long period a date falls in, inside its financial year. */
const periodOf = (dateKey) => {
  const year = financialYearOf(dateKey);
  if (!year) return null;
  const text = String(dateKey).slice(0, 10);
  const [calendarYear, month] = text.split("-").map((part) => Number(part));
  const lastDay = new Date(Date.UTC(calendarYear, month, 0)).getUTCDate();
  return {
    financialYear: year.label,
    code: `${text.slice(0, 7)}`,
    startDate: `${text.slice(0, 7)}-01`,
    endDate: `${text.slice(0, 7)}-${String(lastDay).padStart(2, "0")}`,
  };
};

/**
 * Checks the lines of an entry before anything is written. Returns `{ error }` or the cleaned
 * lines with their totals.
 *
 * Every line carries exactly one of debit or credit. A line with both, or with neither, is a
 * line somebody has had to interpret, and a ledger that needs interpreting is not a ledger.
 */
const readJournalLines = (lines = []) => {
  if (!Array.isArray(lines) || lines.length < 2) {
    return { error: "A journal entry needs at least two lines." };
  }
  const cleaned = [];
  let debitTotal = 0;
  let creditTotal = 0;
  for (const [index, line] of lines.entries()) {
    const accountKey = String(line?.account || line?.system_key || "").trim().toUpperCase();
    if (!accountKey) {
      return { error: `Line ${index + 1} names no account.` };
    }
    const debit = Number(line?.debit_paise || 0);
    const credit = Number(line?.credit_paise || 0);
    if (!Number.isInteger(debit) || !Number.isInteger(credit) || debit < 0 || credit < 0) {
      return { error: `Line ${index + 1} must carry whole paise, not a fraction or a negative.` };
    }
    if ((debit > 0) === (credit > 0)) {
      return { error: `Line ${index + 1} must be either a debit or a credit, not both and not neither.` };
    }
    debitTotal += debit;
    creditTotal += credit;
    cleaned.push({
      line_no: index + 1,
      account: accountKey,
      debit_paise: debit,
      credit_paise: credit,
      party_type: line?.party_type || null,
      party_id: line?.party_id ?? null,
      product_id: line?.product_id ?? null,
      inventory_batch_id: line?.inventory_batch_id ?? null,
      narration: line?.narration || null,
    });
  }
  if (debitTotal !== creditTotal) {
    return {
      error: `This entry does not balance: debits ${toRupees(debitTotal)} against credits ${toRupees(creditTotal)}.`,
    };
  }
  if (debitTotal === 0) {
    return { error: "An entry of nothing is not an entry." };
  }
  return { lines: cleaned, debitTotal, creditTotal };
};

/** Every reason a posting can be refused, as codes the caller can act on. */
const POSTING_CODES = Object.freeze({
  UNBALANCED: "LEDGER_ENTRY_UNBALANCED",
  INVALID_LINES: "LEDGER_ENTRY_INVALID_LINES",
  PERIOD_NOT_OPEN: "LEDGER_PERIOD_NOT_OPEN",
  UNKNOWN_ACCOUNT: "LEDGER_ACCOUNT_UNKNOWN",
  ALREADY_POSTED: "LEDGER_ENTRY_ALREADY_POSTED",
  NOT_FOUND: "LEDGER_ENTRY_NOT_FOUND",
  ALREADY_REVERSED: "LEDGER_ENTRY_ALREADY_REVERSED",
});

/**
 * Looks up the company's accounts by `system_key`, in one query. A key the chart does not have
 * is a programming error, not a shop's data problem, so it is refused loudly rather than posted
 * to a guessed account.
 */
const resolveAccountIds = async (client, { companyId, keys }) => {
  const wanted = [...new Set(keys)];
  const result = await client.query(
    `SELECT id, system_key FROM ledger_accounts
     WHERE system_key = ANY($1::text[])
       AND ($2::INTEGER IS NULL OR company_id IS NULL OR company_id = $2)
       AND active IS DISTINCT FROM FALSE`,
    [wanted, companyId ?? null]
  );
  const byKey = new Map(result.rows.map((row) => [row.system_key, row.id]));
  const missing = wanted.filter((key) => !byKey.has(key));
  return { byKey, missing };
};

/**
 * The period a date belongs to, created on first use and refused if it is not OPEN.
 *
 * Created on first use rather than seeded years ahead: a period nobody has posted into carries
 * no information, and a list of empty months is a list somebody has to close one day.
 */
const ensureAccountingPeriod = async (client, { companyId, transactionDate }) => {
  const period = periodOf(transactionDate);
  if (!period) return { error: `${transactionDate} is not a date this ledger can post against.` };
  const existing = await client.query(
    `SELECT id, status FROM accounting_periods
     WHERE company_id IS NOT DISTINCT FROM $1 AND period_code = $2`,
    [companyId ?? null, period.code]
  );
  let row = existing.rows[0];
  if (!row) {
    const created = await client.query(
      `INSERT INTO accounting_periods (
         company_id, financial_year, period_code, start_date, end_date, status
       )
       VALUES ($1, $2, $3, $4, $5, 'OPEN')
       ON CONFLICT ((COALESCE(company_id, 0)), period_code) DO UPDATE SET financial_year = EXCLUDED.financial_year
       RETURNING id, status`,
      [companyId ?? null, period.financialYear, period.code, period.startDate, period.endDate]
    );
    row = created.rows[0];
  }
  if (String(row.status || "OPEN").toUpperCase() !== "OPEN") {
    return {
      error: `${period.code} is ${String(row.status).toLowerCase()}, so nothing can be posted into it. Post the correction in the current month instead.`,
      code: POSTING_CODES.PERIOD_NOT_OPEN,
    };
  }
  return { periodId: row.id, period };
};

/**
 * Writes one balanced journal entry, inside the caller's transaction.
 *
 * The caller owns the transaction on purpose: the entry must commit with the document it
 * describes or not at all. A posting that could commit on its own is a posting that can
 * disagree with the bill it came from.
 *
 * Returns `{ entry, lines, replayed }`, or `{ error, code }`. `replayed: true` means this
 * document had already posted and the existing entry is being returned -- which is the normal,
 * correct answer to a retried sync push, not a failure.
 */
const postJournalEntry = async (client, {
  companyId = null,
  branchId = null,
  operationalLocationId = null,
  voucherType,
  transactionDate,
  postingDate = null,
  sourceModule,
  sourceRef,
  sourceEvent = "CREATE",
  idempotencyKey = null,
  narration = null,
  createdBy = null,
  lines = [],
  reversalOfEntryId = null,
  // Set only by a replay of documents written before the ledger existed. A live posting leaves it
  // null, so "which entries did a replay create" is always answerable, and only those rows are
  // ever removed if a replay is thrown away.
  backfillBatchId = null,
} = {}) => {
  if (!voucherType || !sourceModule || !sourceRef) {
    return { error: "A journal entry must say what it is and which document it came from.", code: POSTING_CODES.INVALID_LINES };
  }
  const read = readJournalLines(lines);
  if (read.error) {
    return {
      error: read.error,
      code: /balance/.test(read.error) ? POSTING_CODES.UNBALANCED : POSTING_CODES.INVALID_LINES,
    };
  }

  // Already posted? Answer with what is there. The unique index is the real guard; this read
  // makes the common case a plain answer instead of a caught constraint violation.
  const existing = await client.query(
    `SELECT * FROM journal_entries
     WHERE source_module = $1 AND source_ref = $2 AND source_event = $3`,
    [sourceModule, String(sourceRef), sourceEvent]
  );
  if (existing.rows[0]) {
    const existingLines = await client.query(
      "SELECT * FROM journal_entry_lines WHERE entry_id = $1 ORDER BY line_no",
      [existing.rows[0].id]
    );
    return { entry: existing.rows[0], lines: existingLines.rows, replayed: true };
  }

  const period = await ensureAccountingPeriod(client, { companyId, transactionDate });
  if (period.error) return { error: period.error, code: period.code || POSTING_CODES.PERIOD_NOT_OPEN };

  const accounts = await resolveAccountIds(client, { companyId, keys: read.lines.map((line) => line.account) });
  if (accounts.missing.length > 0) {
    return {
      error: `This shop's chart of accounts has no ${accounts.missing.join(", ")}. The ledger cannot post against an account it cannot name.`,
      code: POSTING_CODES.UNKNOWN_ACCOUNT,
    };
  }

  // The voucher number is the period plus a number that counts within it, so two shops and two
  // counters cannot produce the same one. It is generated here rather than in a SELECT list,
  // which is how the day book's voucher "numbers" were invented until now.
  const entryResult = await client.query(
    `INSERT INTO journal_entries (
       voucher_no, voucher_type, transaction_date, posting_date, accounting_period_id,
       source_module, source_ref, source_event, status, reversal_of_entry_id,
       company_id, branch_id, operational_location_id, created_by, idempotency_key, narration,
       total_debit_paise, total_credit_paise, backfill_batch_id
     )
     VALUES (
       $1 || '/' || LPAD((
         SELECT COUNT(*) + 1 FROM journal_entries WHERE accounting_period_id = $4
       )::TEXT, 5, '0'),
       $2, $3, COALESCE($11::DATE, $3), $4, $5, $6, $7, 'POSTED', $8, $9, $10, $12, $13, $14, $15, $16, $16, $17
     )
     RETURNING *`,
    [
      period.period.code, voucherType, transactionDate, period.periodId,
      sourceModule, String(sourceRef), sourceEvent, reversalOfEntryId,
      companyId, branchId, postingDate, operationalLocationId, createdBy, idempotencyKey, narration,
      read.debitTotal, backfillBatchId,
    ]
  );
  const entry = entryResult.rows[0];

  const savedLines = [];
  for (const line of read.lines) {
    const saved = await client.query(
      `INSERT INTO journal_entry_lines (
         entry_id, line_no, ledger_account_id, debit_paise, credit_paise,
         party_type, party_id, product_id, inventory_batch_id, narration
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        entry.id, line.line_no, accounts.byKey.get(line.account),
        line.debit_paise, line.credit_paise,
        line.party_type, line.party_id, line.product_id, line.inventory_batch_id,
        line.narration,
      ]
    );
    savedLines.push(saved.rows[0]);
  }
  return { entry, lines: savedLines, replayed: false };
};

/**
 * Reverses a posted entry: the opposite entry, in an open period, linked both ways.
 *
 * This is the only correction the engine allows. A posted entry is never edited and never
 * deleted, because a figure that can be changed afterwards is a figure nobody can audit -- which
 * is exactly the defect the audit found in the operational tables (a completed pending bill
 * rewriting saved bills' profit).
 */
const reverseJournalEntry = async (client, { entryId, reason, createdBy = null, transactionDate = null } = {}) => {
  if (!reason) return { error: "Say why this entry is being reversed.", code: POSTING_CODES.INVALID_LINES };
  const entryResult = await client.query("SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE", [entryId]);
  const entry = entryResult.rows[0];
  if (!entry) return { error: "That journal entry was not found.", code: POSTING_CODES.NOT_FOUND };
  if (String(entry.status || "").toUpperCase() === "REVERSED") {
    return { error: "That entry has already been reversed.", code: POSTING_CODES.ALREADY_REVERSED };
  }
  const lines = await client.query(
    `SELECT l.*, a.system_key
     FROM journal_entry_lines l
     JOIN ledger_accounts a ON a.id = l.ledger_account_id
     WHERE l.entry_id = $1 ORDER BY l.line_no`,
    [entryId]
  );
  const reversal = await postJournalEntry(client, {
    companyId: entry.company_id,
    branchId: entry.branch_id,
    operationalLocationId: entry.operational_location_id,
    voucherType: entry.voucher_type,
    // The reversal belongs to the day it is made, not the day of the entry it undoes: the
    // original day may be closed, and restating it is the thing this engine must not do.
    transactionDate: transactionDate || new Date().toISOString().slice(0, 10),
    sourceModule: entry.source_module,
    sourceRef: entry.source_ref,
    sourceEvent: `REVERSE:${entry.source_event}`,
    createdBy,
    narration: reason,
    reversalOfEntryId: entry.id,
    lines: lines.rows.map((line) => ({
      account: line.system_key,
      debit_paise: Number(line.credit_paise),
      credit_paise: Number(line.debit_paise),
      party_type: line.party_type,
      party_id: line.party_id,
      product_id: line.product_id,
      inventory_batch_id: line.inventory_batch_id,
      narration: line.narration,
    })),
  });
  if (reversal.error) return reversal;
  await client.query(
    "UPDATE journal_entries SET status = 'REVERSED', reversed_by_entry_id = $2 WHERE id = $1",
    [entry.id, reversal.entry.id]
  );
  return { entry: reversal.entry, lines: reversal.lines, reversedEntryId: entry.id };
};

module.exports = {
  PAISE_IN_RUPEE,
  POSTING_CODES,
  ensureAccountingPeriod,
  financialYearOf,
  periodOf,
  postJournalEntry,
  readJournalLines,
  resolveAccountIds,
  reverseJournalEntry,
  toPaise,
  toRupees,
};
