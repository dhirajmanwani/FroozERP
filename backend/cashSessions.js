"use strict";

/*
 * The cash day: what the drawer should hold, what it actually held, and the difference.
 *
 * Every figure the shop was shown about cash until now came out of the books. Nobody ever recorded
 * that a person opened the drawer, counted it and found a different amount -- so a shortage could
 * repeat every week and never appear anywhere. This module is the other half of that: the count,
 * beside the books, with the gap named.
 *
 * Three decisions worth knowing before reading the code:
 *
 * - **Expected cash comes from the ledger and from nowhere else.** It is the CASH_IN_HAND balance
 *   as at the business date -- every cash leg of every bill, receipt, payment, expense, contra and
 *   capital entry the books carry. A second definition built out of the operational tables is
 *   exactly the mistake PR #111 was written to end: two figures that agree until the day they
 *   don't, and then nobody can say which is the shop's cash.
 *
 * - **A day, not a shift.** A journal entry carries a DATE, not a clock time, so the ledger cannot
 *   say which half of a day a cash movement belongs to. An expected figure for four hours would be
 *   a number the books cannot support. One counter per shop, one count a day.
 *
 * - **The close posts the difference.** Short money is an expense (CASH_SHORTAGE), extra money is
 *   shown as a surplus (CASH_SURPLUS), and after the close the ledger's cash balance equals what
 *   was counted. That is the point of counting: without the posting the books would keep carrying
 *   a cash figure the shop has already proved wrong.
 */

/** Why a cash day was refused. Each one is a sentence the counter can act on. */
const CASH_SESSION_CODES = Object.freeze({
  BOOKS_OFF: "CASH_SESSION_BOOKS_OFF",
  BEFORE_BOOKS: "CASH_SESSION_BEFORE_BOOKS",
  NOT_FOUND: "CASH_SESSION_NOT_FOUND",
  ALREADY_CLOSED: "CASH_SESSION_ALREADY_CLOSED",
  NOT_CLOSED: "CASH_SESSION_NOT_CLOSED",
  COUNT_REQUIRED: "CASH_SESSION_COUNT_REQUIRED",
  REASON_REQUIRED: "CASH_SESSION_REASON_REQUIRED",
  FUTURE_DAY: "CASH_SESSION_FUTURE_DAY",
});

const SESSION_STATUS = Object.freeze({ OPEN: "OPEN", CLOSED: "CLOSED" });

/**
 * The ledger's cash balance as at a date, for one shop.
 *
 * Params: `[asAt, branchId, companyId]`. `branchId` null means every shop of the company, which is
 * how the owner sees the whole business; a counter always passes its own.
 *
 * `je.status` is deliberately NOT filtered. `reverseJournalEntry` marks the original REVERSED and
 * posts an opposite entry, so the pair already nets to nothing; excluding the original would leave
 * the reversal standing alone and take the money off twice. (PR #119 shipped that bug once.)
 */
const CASH_BALANCE_SQL = `
  SELECT COALESCE(SUM(jel.debit_paise - jel.credit_paise), 0)::BIGINT AS balance_paise,
         COUNT(*)::INTEGER AS line_count
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key = 'CASH_IN_HAND'
    AND je.transaction_date <= $1::date
    AND ($2::integer IS NULL OR je.branch_id = $2::integer)
    AND je.company_id IS NOT DISTINCT FROM $3`;

const paiseToRupees = (paise) => Math.round(Number(paise || 0)) / 100;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** A date as YYYY-MM-DD, whatever the driver handed back. Never a Date: see PR #125. */
const dayKey = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return null;
};

/** The day before a YYYY-MM-DD day, as YYYY-MM-DD. */
const previousDay = (businessDate) => {
  const key = dayKey(businessDate);
  if (!key) return null;
  const parsed = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCDate(parsed.getUTCDate() - 1);
  return parsed.toISOString().slice(0, 10);
};

/**
 * What the books say the drawer holds: at the start of the day and at the end of it.
 *
 * `lineCount` is how the caller tells "no cash moved that day" from "the books do not reach that
 * day at all" -- the second must never be shown as a tidy ₹0.00 expected.
 */
const readExpectedCash = async (client, { branchId = null, companyId = null, businessDate } = {}) => {
  const day = dayKey(businessDate);
  const before = previousDay(day);
  const [closing, opening] = await Promise.all([
    client.query(CASH_BALANCE_SQL, [day, branchId, companyId ?? null]),
    client.query(CASH_BALANCE_SQL, [before, branchId, companyId ?? null]),
  ]);
  const expectedPaise = Number(closing.rows[0]?.balance_paise || 0);
  const openingPaise = Number(opening.rows[0]?.balance_paise || 0);
  return {
    businessDate: day,
    openingAmount: paiseToRupees(openingPaise),
    expectedAmount: paiseToRupees(expectedPaise),
    movementAmount: paiseToRupees(expectedPaise - openingPaise),
    lineCount: Number(closing.rows[0]?.line_count || 0),
  };
};

/** One shop's row for one day, or null. */
const readCashSession = async (client, { branchId = null, businessDate } = {}) => {
  const result = await client.query(
    `SELECT *, business_date::text AS business_date
     FROM cash_sessions
     WHERE COALESCE(branch_id, 0) = COALESCE($1::integer, 0)
       AND business_date = $2::date`,
    [branchId, dayKey(businessDate)]
  );
  return result.rows[0] || null;
};

/**
 * Open the day, or hand back the day already open.
 *
 * Opening is not a decision anybody makes: the first time a shop looks at a date, that date's row
 * is created with the books' own opening figure. Asking a counter to type the opening cash would
 * be asking them to restate the books from memory.
 */
const openCashSession = async (client, { branchId = null, companyId = null, operationalLocationId = null, businessDate, userId = null } = {}) => {
  const day = dayKey(businessDate);
  const existing = await readCashSession(client, { branchId, businessDate: day });
  if (existing) return { session: existing, created: false };

  const books = await readExpectedCash(client, { branchId, companyId, businessDate: day });
  const inserted = await client.query(
    `INSERT INTO cash_sessions (business_date, branch_id, company_id, operational_location_id, opening_amount, session_status, opened_by)
     VALUES ($1::date, $2, $3, $4, $5, 'OPEN', $6)
     ON CONFLICT ((COALESCE(branch_id, 0)), business_date) DO NOTHING
     RETURNING *, business_date::text AS business_date`,
    [day, branchId, companyId ?? null, operationalLocationId ?? null, Math.max(0, books.openingAmount), userId]
  );
  if (inserted.rows[0]) return { session: inserted.rows[0], created: true };
  // Two counters opened the same day at the same moment: the other one won, and its row is the day.
  return { session: await readCashSession(client, { branchId, businessDate: day }), created: false };
};

/**
 * Close the day with what was counted.
 *
 * Returns the saved row, with `expected_amount` and `difference_amount` worked out here rather
 * than taken from the caller: a counted figure is the only thing a person may supply, and an
 * expected figure that arrived in a request body would be a figure nobody checked.
 */
const closeCashSession = async (client, { sessionId, countedAmount, remarks = null, denominations = null, userId = null, branchId = null, companyId = null } = {}) => {
  // Number(null) and Number("") are both 0, so a missing figure has to be caught before the
  // conversion: nobody has counted yet must never be saved as a count of zero, which would book
  // the whole drawer as short.
  const given = countedAmount !== null && countedAmount !== undefined && countedAmount !== "";
  const counted = Number(countedAmount);
  if (!given || !Number.isFinite(counted) || counted < 0) {
    return { error: { code: CASH_SESSION_CODES.COUNT_REQUIRED, message: "Enter the cash that was counted." } };
  }

  const current = await client.query(
    `SELECT *, business_date::text AS business_date FROM cash_sessions WHERE id = $1 FOR UPDATE`,
    [sessionId]
  );
  const session = current.rows[0];
  if (!session) {
    return { error: { code: CASH_SESSION_CODES.NOT_FOUND, message: "This cash day was not found." } };
  }
  if (session.session_status === SESSION_STATUS.CLOSED) {
    return { error: { code: CASH_SESSION_CODES.ALREADY_CLOSED, message: "This day is already closed. Reopen it to count again." } };
  }

  const books = await readExpectedCash(client, {
    branchId: branchId ?? session.branch_id ?? null,
    companyId: companyId ?? session.company_id ?? null,
    businessDate: session.business_date,
  });
  const countedRounded = round2(counted);
  const difference = round2(countedRounded - books.expectedAmount);

  const saved = await client.query(
    `UPDATE cash_sessions
     SET counted_amount = $2,
         expected_amount = $3,
         difference_amount = $4,
         opening_amount = $5,
         denomination_counts = $6,
         close_remarks = $7,
         session_status = 'CLOSED',
         close_count = close_count + 1,
         closed_by = $8,
         closed_at = CURRENT_TIMESTAMP
     WHERE id = $1
     RETURNING *, business_date::text AS business_date`,
    [
      sessionId,
      countedRounded,
      books.expectedAmount,
      difference,
      Math.max(0, books.openingAmount),
      denominations ? JSON.stringify(denominations) : null,
      remarks,
      userId,
    ]
  );
  return { session: saved.rows[0], books };
};

/**
 * Take a close back, so the day can be counted again.
 *
 * The posted difference is reversed by the caller through the same door that posted it; this only
 * puts the row back to open and keeps the reason, because a count that was undone is itself
 * something the owner should be able to see afterwards.
 */
const reopenCashSession = async (client, { sessionId, reason, userId = null } = {}) => {
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) {
    return { error: { code: CASH_SESSION_CODES.REASON_REQUIRED, message: "Say why the day is being reopened." } };
  }
  const current = await client.query(
    `SELECT *, business_date::text AS business_date FROM cash_sessions WHERE id = $1 FOR UPDATE`,
    [sessionId]
  );
  const session = current.rows[0];
  if (!session) {
    return { error: { code: CASH_SESSION_CODES.NOT_FOUND, message: "This cash day was not found." } };
  }
  if (session.session_status !== SESSION_STATUS.CLOSED) {
    return { error: { code: CASH_SESSION_CODES.NOT_CLOSED, message: "This day is not closed, so there is nothing to reopen." } };
  }
  const saved = await client.query(
    `UPDATE cash_sessions
     SET session_status = 'OPEN',
         counted_amount = NULL,
         expected_amount = NULL,
         difference_amount = NULL,
         denomination_counts = NULL,
         close_remarks = NULL,
         closed_by = NULL,
         closed_at = NULL,
         reopened_by = $2,
         reopened_at = CURRENT_TIMESTAMP,
         reopen_reason = $3
     WHERE id = $1
     RETURNING *, business_date::text AS business_date`,
    [sessionId, userId, cleanReason]
  );
  return { session: saved.rows[0], previous: session };
};

/** The register: a shop's counted days, newest first. */
const listCashSessions = async (client, { branchId = null, limit = 60 } = {}) => {
  const result = await client.query(
    `SELECT cs.*, cs.business_date::text AS business_date,
            opener.full_name AS opened_by_name,
            closer.full_name AS closed_by_name
     FROM cash_sessions cs
     LEFT JOIN users opener ON opener.id = cs.opened_by
     LEFT JOIN users closer ON closer.id = cs.closed_by
     WHERE ($1::integer IS NULL OR cs.branch_id = $1::integer)
     ORDER BY cs.business_date DESC, cs.id DESC
     LIMIT $2`,
    [branchId, Math.min(Math.max(Number(limit) || 60, 1), 200)]
  );
  return result.rows;
};

/**
 * The journal event name for a close.
 *
 * `(source_module, source_ref, source_event)` is unique, and a reopened day's first entry is
 * reversed but still there, so the second count cannot post as "CLOSE" again. The count number
 * makes each one distinct and is taken from the row, so a retried request builds the same name.
 */
const closeEventName = (closeCount) => {
  const count = Number(closeCount);
  return !Number.isFinite(count) || count <= 1 ? "CLOSE" : `CLOSE:${Math.trunc(count)}`;
};

module.exports = {
  CASH_BALANCE_SQL,
  CASH_SESSION_CODES,
  SESSION_STATUS,
  closeCashSession,
  closeEventName,
  dayKey,
  listCashSessions,
  openCashSession,
  previousDay,
  readCashSession,
  readExpectedCash,
  reopenCashSession,
};
