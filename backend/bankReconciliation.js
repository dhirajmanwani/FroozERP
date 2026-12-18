"use strict";

/*
 * Ticking the bank statement against the books.
 *
 * The books can say what the bank balance ought to be; the bank says what it is. They disagree for
 * ordinary reasons -- a cheque written but not presented, a deposit made after the statement was
 * printed, a bank charge nobody has entered -- and the only way to tell an ordinary difference from
 * a missing entry is to go line by line and tick what has appeared.
 *
 * The arithmetic this module exists to get right:
 *
 *     books balance  -  what has not cleared  =  what the bank should be showing
 *     that figure     -  the statement balance =  the difference that needs explaining
 *
 * A difference of zero means every rupee is accounted for. A difference that is NOT zero is the
 * useful answer, and it is never rounded away or shown as agreement: it is the whole reason the
 * screen exists. Nothing here posts a journal entry -- a bank charge found on the statement is
 * entered as an expense, by the person, on the screen that already does that.
 */

const BANK_RECONCILIATION_CODES = Object.freeze({
  NOT_FOUND: "BANK_RECONCILIATION_NOT_FOUND",
  ALREADY_AGREED: "BANK_RECONCILIATION_ALREADY_AGREED",
  INVALID: "BANK_RECONCILIATION_INVALID_REQUEST",
  LINE_NOT_BANK: "BANK_RECONCILIATION_LINE_NOT_BANK",
});

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const paiseToRupees = (paise) => Math.round(Number(paise || 0)) / 100;

/** A number, or null when there isn't one. `Number(null)` is 0, so absence is checked first. */
const amountOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Every bank line in the books up to a date, with whether it has been ticked.
 *
 * One row per journal LINE, not per voucher: a voucher can touch the bank once and the cash drawer
 * twice, and only the bank leg appears on a bank statement.
 *
 * `je.status` is not filtered: a reversal pair nets to nothing, and leaving the reversed original
 * out would leave its reversal standing alone and take the money off twice (PR #119). Both show on
 * the list, which is right -- a correction appears on the statement screen as the two lines it is.
 */
const BANK_LINES_SQL = `
  SELECT jel.id AS line_id,
         je.id AS entry_id,
         je.voucher_no,
         je.voucher_type,
         je.transaction_date::text AS transaction_date,
         je.narration,
         je.source_module,
         jel.debit_paise::BIGINT AS debit_paise,
         jel.credit_paise::BIGINT AS credit_paise,
         mark.id AS mark_id,
         mark.cleared_on::text AS cleared_on
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  LEFT JOIN bank_statement_marks mark ON mark.line_id = jel.id
  WHERE la.system_key = 'BANK'
    AND je.transaction_date <= $1::date
    AND ($2::integer IS NULL OR je.branch_id = $2::integer)
    AND je.company_id IS NOT DISTINCT FROM $3
  ORDER BY je.transaction_date, je.id, jel.line_no`;

/**
 * The reconciliation as at a date: every bank line, and the four figures that follow from it.
 *
 * `statementBalance` is the only figure that comes from a person. Everything else is read.
 */
const readBankReconciliation = async (client, { branchId = null, companyId = null, asAt, statementBalance = null } = {}) => {
  const result = await client.query(BANK_LINES_SQL, [asAt, branchId, companyId ?? null]);
  let balancePaise = 0;
  let unclearedPaise = 0;
  const lines = result.rows.map((row) => {
    const movement = Number(row.debit_paise || 0) - Number(row.credit_paise || 0);
    balancePaise += movement;
    const cleared = row.mark_id !== null && row.mark_id !== undefined;
    if (!cleared) unclearedPaise += movement;
    return {
      lineId: row.line_id,
      entryId: row.entry_id,
      voucherNo: row.voucher_no,
      voucherType: row.voucher_type,
      transactionDate: row.transaction_date,
      narration: row.narration,
      sourceModule: row.source_module,
      // In and out as the bank would say it: money into the account is a debit in the books.
      amountIn: paiseToRupees(Math.max(movement, 0)),
      amountOut: paiseToRupees(Math.max(-movement, 0)),
      movement: paiseToRupees(movement),
      cleared,
      clearedOn: row.cleared_on || null,
    };
  });

  const ledgerBalance = paiseToRupees(balancePaise);
  const unclearedAmount = paiseToRupees(unclearedPaise);
  const expectedOnStatement = round2(ledgerBalance - unclearedAmount);
  const statement = amountOrNull(statementBalance);
  return {
    asAt,
    lines,
    lineCount: lines.length,
    ledgerBalance,
    unclearedAmount,
    unclearedCount: lines.filter((line) => !line.cleared).length,
    expectedOnStatement,
    // Null, not zero, while nobody has typed what the bank says: "not told yet" and "agrees to the
    // paisa" are different answers and must never look the same.
    statementBalance: statement,
    difference: statement === null ? null : round2(expectedOnStatement - statement),
    agrees: statement === null ? null : round2(expectedOnStatement - statement) === 0,
  };
};

/** Tick one line as appeared on the statement. Ticking an already-ticked line changes nothing. */
const markLineCleared = async (client, { lineId, reconciliationId = null, clearedOn = null, companyId = null, userId = null } = {}) => {
  const line = await client.query(
    `SELECT jel.id, la.system_key
     FROM journal_entry_lines jel
     JOIN ledger_accounts la ON la.id = jel.ledger_account_id
     WHERE jel.id = $1`,
    [lineId]
  );
  if (line.rows.length === 0) {
    return { error: { code: BANK_RECONCILIATION_CODES.NOT_FOUND, message: "That entry line was not found." } };
  }
  if (line.rows[0].system_key !== "BANK") {
    // A cash or UPI line cannot appear on a bank statement, and ticking one would quietly take it
    // out of the uncleared figure for an account it was never in.
    return {
      error: {
        code: BANK_RECONCILIATION_CODES.LINE_NOT_BANK,
        message: "Only a bank line can be ticked off against a bank statement.",
      },
    };
  }
  const saved = await client.query(
    `INSERT INTO bank_statement_marks (line_id, reconciliation_id, cleared_on, company_id, marked_by)
     VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5)
     ON CONFLICT (line_id) DO UPDATE SET reconciliation_id = EXCLUDED.reconciliation_id, cleared_on = EXCLUDED.cleared_on
     RETURNING *, cleared_on::text AS cleared_on`,
    [lineId, reconciliationId, clearedOn, companyId ?? null, userId]
  );
  return { mark: saved.rows[0] };
};

/** Untick one. Nothing in any statement changes: the mark is metadata, never an entry. */
const unmarkLineCleared = async (client, { lineId } = {}) => {
  // PGlite reports no rowCount for a DELETE, so what was removed is counted first.
  const existing = await client.query("SELECT id FROM bank_statement_marks WHERE line_id = $1", [lineId]);
  if (existing.rows.length === 0) {
    return { error: { code: BANK_RECONCILIATION_CODES.NOT_FOUND, message: "That line was not ticked." } };
  }
  await client.query("DELETE FROM bank_statement_marks WHERE line_id = $1", [lineId]);
  return { removed: existing.rows.length };
};

/**
 * Save what the bank's statement says, and agree the date when it is asked for.
 *
 * The three read figures are stored as they stood at that moment rather than recomputed later: a
 * reconciliation is a statement about a moment, and recomputing it would quietly rewrite what was
 * agreed.
 */
const saveBankReconciliation = async (client, {
  branchId = null,
  companyId = null,
  statementDate,
  statementBalance,
  notes = null,
  agree = false,
  userId = null,
} = {}) => {
  const balance = amountOrNull(statementBalance);
  if (balance === null) {
    return { error: { code: BANK_RECONCILIATION_CODES.INVALID, message: "Enter the balance the bank's statement shows." } };
  }
  const books = await readBankReconciliation(client, { branchId, companyId, asAt: statementDate, statementBalance: balance });
  const saved = await client.query(
    `INSERT INTO bank_reconciliations (
       statement_date, statement_balance, ledger_balance, uncleared_amount, difference_amount,
       notes, branch_id, company_id, reconciliation_status, created_by, agreed_by, agreed_at
     )
     VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9::varchar, $10::integer,
             CASE WHEN $9::varchar = 'AGREED' THEN $10::integer ELSE NULL END,
             CASE WHEN $9::varchar = 'AGREED' THEN CURRENT_TIMESTAMP ELSE NULL END)
     ON CONFLICT ((COALESCE(branch_id, 0)), statement_date) DO UPDATE SET
       statement_balance = EXCLUDED.statement_balance,
       ledger_balance = EXCLUDED.ledger_balance,
       uncleared_amount = EXCLUDED.uncleared_amount,
       difference_amount = EXCLUDED.difference_amount,
       notes = EXCLUDED.notes,
       reconciliation_status = EXCLUDED.reconciliation_status,
       agreed_by = EXCLUDED.agreed_by,
       agreed_at = EXCLUDED.agreed_at
     RETURNING *, statement_date::text AS statement_date`,
    [
      statementDate,
      balance,
      books.ledgerBalance,
      books.unclearedAmount,
      books.difference,
      notes,
      branchId,
      companyId ?? null,
      agree ? "AGREED" : "OPEN",
      userId,
    ]
  );
  return { reconciliation: saved.rows[0], books };
};

/** The history: what was agreed, when, and what was still to clear then. */
const listBankReconciliations = async (client, { branchId = null, limit = 24 } = {}) => {
  const result = await client.query(
    `SELECT br.*, br.statement_date::text AS statement_date,
            u.full_name AS created_by_name,
            a.full_name AS agreed_by_name
     FROM bank_reconciliations br
     LEFT JOIN users u ON u.id = br.created_by
     LEFT JOIN users a ON a.id = br.agreed_by
     WHERE ($1::integer IS NULL OR br.branch_id = $1::integer)
     ORDER BY br.statement_date DESC, br.id DESC
     LIMIT $2`,
    [branchId, Math.min(Math.max(Number(limit) || 24, 1), 120)]
  );
  return result.rows;
};

module.exports = {
  BANK_LINES_SQL,
  BANK_RECONCILIATION_CODES,
  listBankReconciliations,
  markLineCleared,
  readBankReconciliation,
  saveBankReconciliation,
  unmarkLineCleared,
};
