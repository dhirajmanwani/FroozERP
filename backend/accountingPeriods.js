"use strict";

/*
 * Closing a month, and the one way a closed month can still be corrected.
 *
 * The posting engine has refused to post into a period that is not OPEN since migration 040. What
 * did not exist is any way to close one. This module is that, and the workflow of spec section 31
 * beside it.
 *
 * Two rules decide almost everything here:
 *
 * 1. **A month is closed only when its books hold together.** Closing a month whose entries do not
 *    balance records a sign-off on figures nobody checked. So the trial balance for the month is
 *    read first and an out-of-balance month is refused, saying by how much.
 *
 * 2. **Months close in order.** Closing November while October is still open signs off a figure
 *    that can still move underneath it, because October's opening balances feed November's. An
 *    earlier open month is refused by name.
 *
 * And the one that matters most: **a posted entry is never edited and never deleted**. Correcting
 * one means posting its opposite, in an open month, linked both ways -- which is what
 * `reverseJournalEntry` has always done. What this module adds is the asking: who wanted the
 * change, why, who allowed it, and which entry answered. Without that row a reversal in the ledger
 * is a reversal nobody can explain.
 */

const ledgerPosting = require("./ledgerPosting");

const PERIOD_CODES = Object.freeze({
  NOT_FOUND: "ACCOUNTING_PERIOD_NOT_FOUND",
  NOT_OPEN: "ACCOUNTING_PERIOD_NOT_OPEN",
  NOT_CLOSED: "ACCOUNTING_PERIOD_NOT_CLOSED",
  LOCKED: "ACCOUNTING_PERIOD_LOCKED",
  EARLIER_OPEN: "ACCOUNTING_PERIOD_EARLIER_MONTH_OPEN",
  UNBALANCED: "ACCOUNTING_PERIOD_UNBALANCED",
  REASON_REQUIRED: "ACCOUNTING_PERIOD_REASON_REQUIRED",
  CORRECTION_NOT_FOUND: "JOURNAL_CORRECTION_NOT_FOUND",
  CORRECTION_ALREADY_DECIDED: "JOURNAL_CORRECTION_ALREADY_DECIDED",
  CORRECTION_ALREADY_OPEN: "JOURNAL_CORRECTION_ALREADY_OPEN",
  ENTRY_NOT_FOUND: "JOURNAL_ENTRY_NOT_FOUND",
  ENTRY_ALREADY_REVERSED: "JOURNAL_ENTRY_ALREADY_REVERSED",
});

const PERIOD_STATUS = Object.freeze({ OPEN: "OPEN", CLOSED: "CLOSED", LOCKED: "LOCKED" });

const toRupees = (paise) => Math.round(Number(paise || 0)) / 100;

const trimmed = (value) => String(value === null || value === undefined ? "" : value).trim();

/**
 * Every period, with what the ledger holds in it.
 *
 * `je.status` is not filtered, for the PR #119 reason: a reversal pair already nets to nothing, and
 * leaving the reversed original out leaves its reversal standing alone and takes the money off
 * twice. The counts below are counts of entries, reversed ones included, which is what a person
 * closing a month needs to see.
 */
const PERIODS_SQL = `
  SELECT p.id,
         p.period_code,
         p.financial_year,
         p.start_date::text AS start_date,
         p.end_date::text AS end_date,
         p.status,
         p.closing_note,
         p.closed_at,
         p.locked_at,
         p.reopened_at,
         p.reopen_reason,
         COALESCE(p.reopen_count, 0) AS reopen_count,
         closer.full_name AS closed_by_name,
         locker.full_name AS locked_by_name,
         reopener.full_name AS reopened_by_name,
         COALESCE(stat.entry_count, 0) AS entry_count,
         COALESCE(stat.debit_paise, 0) AS debit_paise,
         COALESCE(stat.credit_paise, 0) AS credit_paise
  FROM accounting_periods p
  LEFT JOIN users closer ON closer.id = p.closed_by
  LEFT JOIN users locker ON locker.id = p.locked_by
  LEFT JOIN users reopener ON reopener.id = p.reopened_by
  LEFT JOIN LATERAL (
    SELECT COUNT(DISTINCT je.id) AS entry_count,
           COALESCE(SUM(jel.debit_paise), 0) AS debit_paise,
           COALESCE(SUM(jel.credit_paise), 0) AS credit_paise
    FROM journal_entries je
    JOIN journal_entry_lines jel ON jel.entry_id = je.id
    WHERE je.accounting_period_id = p.id
  ) stat ON TRUE
  WHERE p.company_id IS NOT DISTINCT FROM $1
  ORDER BY p.period_code DESC`;

/**
 * The months, newest first, each saying whether its books hold together.
 *
 * `balanced` is computed from the entries, never stored: a stored flag is a flag that can be true
 * about a month that has since changed.
 */
const listPeriods = async (client, { companyId = null } = {}) => {
  const result = await client.query(PERIODS_SQL, [companyId ?? null]);
  return result.rows.map((row) => {
    const debit = Number(row.debit_paise || 0);
    const credit = Number(row.credit_paise || 0);
    return {
      id: row.id,
      periodCode: row.period_code,
      financialYear: row.financial_year,
      startDate: row.start_date,
      endDate: row.end_date,
      status: String(row.status || PERIOD_STATUS.OPEN).toUpperCase(),
      entryCount: Number(row.entry_count || 0),
      debitTotal: toRupees(debit),
      creditTotal: toRupees(credit),
      difference: toRupees(debit - credit),
      balanced: debit === credit,
      closingNote: row.closing_note || null,
      closedAt: row.closed_at || null,
      closedByName: row.closed_by_name || null,
      lockedAt: row.locked_at || null,
      lockedByName: row.locked_by_name || null,
      reopenedAt: row.reopened_at || null,
      reopenedByName: row.reopened_by_name || null,
      reopenReason: row.reopen_reason || null,
      reopenCount: Number(row.reopen_count || 0),
    };
  });
};

const readPeriod = async (client, { periodId, companyId = null, forUpdate = false } = {}) => {
  const result = await client.query(
    `SELECT id, period_code, status, COALESCE(reopen_count, 0) AS reopen_count
     FROM accounting_periods
     WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [periodId, companyId ?? null]
  );
  return result.rows[0] || null;
};

/** Debits and credits inside one period, in paise. The month's own trial balance. */
const periodBalance = async (client, { periodId }) => {
  const result = await client.query(
    `SELECT COALESCE(SUM(jel.debit_paise), 0) AS debit_paise,
            COALESCE(SUM(jel.credit_paise), 0) AS credit_paise,
            COUNT(DISTINCT je.id) AS entry_count
     FROM journal_entries je
     JOIN journal_entry_lines jel ON jel.entry_id = je.id
     WHERE je.accounting_period_id = $1`,
    [periodId]
  );
  const row = result.rows[0] || {};
  const debit = Number(row.debit_paise || 0);
  const credit = Number(row.credit_paise || 0);
  return { debitPaise: debit, creditPaise: credit, entryCount: Number(row.entry_count || 0), balanced: debit === credit };
};

/** The earliest month before this one that is still OPEN, or null. Months close in order. */
const earlierOpenPeriod = async (client, { periodCode, companyId = null }) => {
  const result = await client.query(
    `SELECT period_code FROM accounting_periods
     WHERE company_id IS NOT DISTINCT FROM $1
       AND period_code < $2
       AND status = 'OPEN'
     ORDER BY period_code
     LIMIT 1`,
    [companyId ?? null, periodCode]
  );
  return result.rows[0]?.period_code || null;
};

const writeAudit = async (client, { action, periodId = null, entryId = null, companyId = null, actorId = null, reason = null, detail = null }) => {
  await client.query(
    `INSERT INTO financial_audit_log (action, entry_id, accounting_period_id, company_id, actor_id, reason, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [action, entryId, periodId, companyId ?? null, actorId ?? null, reason, detail ? JSON.stringify(detail) : null]
  );
};

/**
 * Close a month.
 *
 * Refused, changing nothing, when the month is not OPEN, when an earlier month is still open, or
 * when the month's own debits and credits disagree. The last of those is the one that matters: a
 * closed month is a signature, and signing an out-of-balance month would put the engine's whole
 * claim in doubt.
 */
const closePeriod = async (client, { periodId, companyId = null, note = null, userId = null } = {}) => {
  const period = await readPeriod(client, { periodId, companyId, forUpdate: true });
  if (!period) return { error: { code: PERIOD_CODES.NOT_FOUND, message: "That month was not found." } };
  const status = String(period.status || "").toUpperCase();
  if (status !== PERIOD_STATUS.OPEN) {
    return {
      error: {
        code: status === PERIOD_STATUS.LOCKED ? PERIOD_CODES.LOCKED : PERIOD_CODES.NOT_OPEN,
        message: `${period.period_code} is already ${status.toLowerCase()}.`,
      },
    };
  }
  const earlier = await earlierOpenPeriod(client, { periodCode: period.period_code, companyId });
  if (earlier) {
    return {
      error: {
        code: PERIOD_CODES.EARLIER_OPEN,
        message: `${earlier} is still open. Months are closed oldest first, because an earlier month's figures feed this one.`,
      },
    };
  }
  const balance = await periodBalance(client, { periodId });
  if (!balance.balanced) {
    return {
      error: {
        code: PERIOD_CODES.UNBALANCED,
        message: `${period.period_code} does not balance: debits and credits differ by ₹${Math.abs(toRupees(balance.debitPaise - balance.creditPaise)).toFixed(2)}. A month is not signed off until its books hold together.`,
      },
    };
  }
  const updated = await client.query(
    `UPDATE accounting_periods
     SET status = 'CLOSED', closed_by = $2, closed_at = CURRENT_TIMESTAMP, closing_note = $3
     WHERE id = $1
     RETURNING id, period_code, status`,
    [periodId, userId ?? null, trimmed(note) || null]
  );
  await writeAudit(client, {
    action: "PERIOD_CLOSED",
    periodId,
    companyId,
    actorId: userId,
    reason: trimmed(note) || null,
    detail: { periodCode: period.period_code, entryCount: balance.entryCount },
  });
  return { period: updated.rows[0], entryCount: balance.entryCount };
};

/**
 * Lock a closed month, which no route reopens.
 *
 * Deliberately a second step rather than part of closing: closing is the monthly habit, and locking
 * is the decision that a year is finished. A habit that quietly made things permanent would be a
 * trap.
 */
const lockPeriod = async (client, { periodId, companyId = null, note = null, userId = null } = {}) => {
  const period = await readPeriod(client, { periodId, companyId, forUpdate: true });
  if (!period) return { error: { code: PERIOD_CODES.NOT_FOUND, message: "That month was not found." } };
  const status = String(period.status || "").toUpperCase();
  if (status === PERIOD_STATUS.LOCKED) {
    return { error: { code: PERIOD_CODES.LOCKED, message: `${period.period_code} is already locked.` } };
  }
  if (status !== PERIOD_STATUS.CLOSED) {
    return {
      error: {
        code: PERIOD_CODES.NOT_CLOSED,
        message: `${period.period_code} has to be closed before it can be locked.`,
      },
    };
  }
  const updated = await client.query(
    `UPDATE accounting_periods
     SET status = 'LOCKED', locked_by = $2, locked_at = CURRENT_TIMESTAMP,
         closing_note = COALESCE($3, closing_note)
     WHERE id = $1
     RETURNING id, period_code, status`,
    [periodId, userId ?? null, trimmed(note) || null]
  );
  await writeAudit(client, {
    action: "PERIOD_LOCKED",
    periodId,
    companyId,
    actorId: userId,
    reason: trimmed(note) || null,
    detail: { periodCode: period.period_code },
  });
  return { period: updated.rows[0] };
};

/**
 * Reopen a closed month. A reason is required and the count of reopenings is kept.
 *
 * A LOCKED month is refused here and nowhere else undoes it: that is what LOCKED means. The count
 * exists because a month reopened three times is a month whose figures an owner should distrust,
 * and nothing else on the screen would say so.
 */
const reopenPeriod = async (client, { periodId, companyId = null, reason, userId = null } = {}) => {
  if (!trimmed(reason)) {
    return { error: { code: PERIOD_CODES.REASON_REQUIRED, message: "Say why this month is being reopened." } };
  }
  const period = await readPeriod(client, { periodId, companyId, forUpdate: true });
  if (!period) return { error: { code: PERIOD_CODES.NOT_FOUND, message: "That month was not found." } };
  const status = String(period.status || "").toUpperCase();
  if (status === PERIOD_STATUS.LOCKED) {
    return {
      error: {
        code: PERIOD_CODES.LOCKED,
        message: `${period.period_code} is locked. A locked month is not reopened by anybody; a correction goes into the current month instead.`,
      },
    };
  }
  if (status !== PERIOD_STATUS.CLOSED) {
    return { error: { code: PERIOD_CODES.NOT_CLOSED, message: `${period.period_code} is already open.` } };
  }
  const updated = await client.query(
    `UPDATE accounting_periods
     SET status = 'OPEN', reopened_by = $2, reopened_at = CURRENT_TIMESTAMP,
         reopen_reason = $3, reopen_count = COALESCE(reopen_count, 0) + 1
     WHERE id = $1
     RETURNING id, period_code, status, reopen_count`,
    [periodId, userId ?? null, trimmed(reason)]
  );
  await writeAudit(client, {
    action: "PERIOD_REOPENED",
    periodId,
    companyId,
    actorId: userId,
    reason: trimmed(reason),
    detail: { periodCode: period.period_code, reopenCount: Number(updated.rows[0]?.reopen_count || 0) },
  });
  return { period: updated.rows[0] };
};

/* ----------------------------------------------------------------------------------------------
 * Spec section 31: the correction workflow.
 * ------------------------------------------------------------------------------------------- */

const CORRECTIONS_SQL = `
  SELECT c.id,
         c.entry_id,
         c.reversal_entry_id,
         c.correction_status,
         c.reason,
         c.decision_note,
         c.requested_at,
         c.decided_at,
         requester.full_name AS requested_by_name,
         decider.full_name AS decided_by_name,
         je.voucher_no,
         je.voucher_type,
         je.transaction_date::text AS transaction_date,
         je.narration,
         je.status AS entry_status,
         p.period_code,
         p.status AS period_status,
         COALESCE(total.debit_paise, 0) AS debit_paise
  FROM journal_corrections c
  JOIN journal_entries je ON je.id = c.entry_id
  LEFT JOIN accounting_periods p ON p.id = je.accounting_period_id
  LEFT JOIN users requester ON requester.id = c.requested_by
  LEFT JOIN users decider ON decider.id = c.decided_by
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(debit_paise), 0) AS debit_paise FROM journal_entry_lines WHERE entry_id = je.id
  ) total ON TRUE
  WHERE c.company_id IS NOT DISTINCT FROM $1
  ORDER BY (c.correction_status = 'REQUESTED') DESC, c.id DESC
  LIMIT $2`;

const listCorrections = async (client, { companyId = null, limit = 50 } = {}) => {
  const result = await client.query(CORRECTIONS_SQL, [companyId ?? null, Math.min(Math.max(Number(limit) || 50, 1), 200)]);
  return result.rows.map((row) => ({
    id: row.id,
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    status: String(row.correction_status || "REQUESTED").toUpperCase(),
    reason: row.reason,
    decisionNote: row.decision_note || null,
    requestedAt: row.requested_at,
    requestedByName: row.requested_by_name || null,
    decidedAt: row.decided_at || null,
    decidedByName: row.decided_by_name || null,
    voucherNo: row.voucher_no,
    voucherType: row.voucher_type,
    transactionDate: row.transaction_date,
    narration: row.narration || null,
    entryStatus: String(row.entry_status || "POSTED").toUpperCase(),
    periodCode: row.period_code || null,
    periodStatus: row.period_status ? String(row.period_status).toUpperCase() : null,
    // One side of a balanced entry is the entry's size. Debits, by convention.
    amount: toRupees(row.debit_paise),
  }));
};

/** Ask for a posted entry to be corrected. Asking changes no figure. */
const requestCorrection = async (client, { entryId, reason, companyId = null, branchId = null, userId = null } = {}) => {
  if (!trimmed(reason)) {
    return { error: { code: PERIOD_CODES.REASON_REQUIRED, message: "Say what is wrong with this entry." } };
  }
  const entryResult = await client.query(
    "SELECT id, status, voucher_no, company_id FROM journal_entries WHERE id = $1",
    [entryId]
  );
  const entry = entryResult.rows[0];
  if (!entry) return { error: { code: PERIOD_CODES.ENTRY_NOT_FOUND, message: "That ledger entry was not found." } };
  if (String(entry.status || "").toUpperCase() === "REVERSED") {
    return {
      error: {
        code: PERIOD_CODES.ENTRY_ALREADY_REVERSED,
        message: `Voucher ${entry.voucher_no} has already been reversed. Its correction is already in the books.`,
      },
    };
  }
  const open = await client.query(
    "SELECT id FROM journal_corrections WHERE entry_id = $1 AND correction_status = 'REQUESTED'",
    [entryId]
  );
  if (open.rows[0]) {
    return {
      error: {
        code: PERIOD_CODES.CORRECTION_ALREADY_OPEN,
        message: `Somebody has already asked for voucher ${entry.voucher_no} to be corrected. That request is still waiting.`,
      },
    };
  }
  const inserted = await client.query(
    `INSERT INTO journal_corrections (entry_id, reason, company_id, branch_id, requested_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, entry_id, correction_status, reason, requested_at`,
    [entryId, trimmed(reason), companyId ?? null, branchId ?? null, userId ?? null]
  );
  await writeAudit(client, {
    action: "CORRECTION_REQUESTED",
    entryId,
    companyId,
    actorId: userId,
    reason: trimmed(reason),
    detail: { voucherNo: entry.voucher_no, correctionId: inserted.rows[0].id },
  });
  return { correction: inserted.rows[0] };
};

/**
 * Allow a correction: post the opposite entry, in today's month, and link the two.
 *
 * The reversal goes through `reverseJournalEntry`, which is the engine's one door for this -- so
 * the original is marked REVERSED, the pair is linked both ways, and the new entry lands in a month
 * that is open. Nothing restates the closed month, which is the whole point.
 */
const approveCorrection = async (client, { correctionId, decisionNote = null, companyId = null, userId = null, today = null } = {}) => {
  const current = await client.query(
    "SELECT id, entry_id, correction_status, reason FROM journal_corrections WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2 FOR UPDATE",
    [correctionId, companyId ?? null]
  );
  const correction = current.rows[0];
  if (!correction) return { error: { code: PERIOD_CODES.CORRECTION_NOT_FOUND, message: "That correction request was not found." } };
  if (String(correction.correction_status || "").toUpperCase() !== "REQUESTED") {
    return {
      error: {
        code: PERIOD_CODES.CORRECTION_ALREADY_DECIDED,
        message: `That request has already been ${String(correction.correction_status).toLowerCase()}.`,
      },
    };
  }
  const reversal = await ledgerPosting.reverseJournalEntry(client, {
    entryId: correction.entry_id,
    reason: trimmed(decisionNote) || correction.reason,
    createdBy: userId,
    transactionDate: today || new Date().toISOString().slice(0, 10),
  });
  if (reversal.error) {
    return { error: { code: reversal.code || "LEDGER_REVERSAL_FAILED", message: reversal.error } };
  }
  const updated = await client.query(
    `UPDATE journal_corrections
     SET correction_status = 'APPROVED', reversal_entry_id = $2, decided_by = $3,
         decided_at = CURRENT_TIMESTAMP, decision_note = $4
     WHERE id = $1
     RETURNING id, entry_id, reversal_entry_id, correction_status`,
    [correctionId, reversal.entry.id, userId ?? null, trimmed(decisionNote) || null]
  );
  await writeAudit(client, {
    action: "CORRECTION_APPROVED",
    entryId: correction.entry_id,
    companyId,
    actorId: userId,
    reason: trimmed(decisionNote) || correction.reason,
    detail: { correctionId, reversalEntryId: reversal.entry.id, voucherNo: reversal.entry.voucher_no },
  });
  return { correction: updated.rows[0], reversalEntryId: reversal.entry.id, voucherNo: reversal.entry.voucher_no };
};

/** Refuse a correction. The refusal is kept: an owner saying no is part of the record. */
const rejectCorrection = async (client, { correctionId, decisionNote, companyId = null, userId = null } = {}) => {
  if (!trimmed(decisionNote)) {
    return { error: { code: PERIOD_CODES.REASON_REQUIRED, message: "Say why this correction is being refused." } };
  }
  const current = await client.query(
    "SELECT id, entry_id, correction_status FROM journal_corrections WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2 FOR UPDATE",
    [correctionId, companyId ?? null]
  );
  const correction = current.rows[0];
  if (!correction) return { error: { code: PERIOD_CODES.CORRECTION_NOT_FOUND, message: "That correction request was not found." } };
  if (String(correction.correction_status || "").toUpperCase() !== "REQUESTED") {
    return {
      error: {
        code: PERIOD_CODES.CORRECTION_ALREADY_DECIDED,
        message: `That request has already been ${String(correction.correction_status).toLowerCase()}.`,
      },
    };
  }
  const updated = await client.query(
    `UPDATE journal_corrections
     SET correction_status = 'REJECTED', decided_by = $2, decided_at = CURRENT_TIMESTAMP, decision_note = $3
     WHERE id = $1
     RETURNING id, entry_id, correction_status`,
    [correctionId, userId ?? null, trimmed(decisionNote)]
  );
  await writeAudit(client, {
    action: "CORRECTION_REJECTED",
    entryId: correction.entry_id,
    companyId,
    actorId: userId,
    reason: trimmed(decisionNote),
    detail: { correctionId },
  });
  return { correction: updated.rows[0] };
};

module.exports = {
  PERIOD_CODES,
  PERIOD_STATUS,
  approveCorrection,
  closePeriod,
  earlierOpenPeriod,
  listCorrections,
  listPeriods,
  lockPeriod,
  periodBalance,
  readPeriod,
  rejectCorrection,
  reopenPeriod,
  requestCorrection,
};
