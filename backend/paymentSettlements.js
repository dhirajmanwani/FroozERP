"use strict";

/*
 * UPI and card money arriving in the bank.
 *
 * A UPI or card bill does not put money in the bank that day: the gateway holds it, keeps its
 * charge, and pays the rest in a day or two. The books have said so since migration 040 -- a UPI
 * bill debits "UPI Receivable (not yet settled)" -- but nothing ever took money out of those
 * accounts, so they could only grow. Six months on, the balance sheet would show lakhs not yet
 * settled for money that reached the bank long ago.
 *
 * Two decisions worth knowing:
 *
 * - **What is still to come is read from the ledger**, not from a sum over bills: the clearing
 *   account's own balance is the one answer, and a second definition built from `sale_payments`
 *   would drift from it the first time a bill was edited.
 * - **The net is never taken from the request.** The gateway's deposit and its charge are the two
 *   facts a person has; `net = gross - charges` is arithmetic, and arithmetic that arrives in a
 *   request body is arithmetic nobody checked.
 */

const SETTLEMENT_CODES = Object.freeze({
  INVALID: "SETTLEMENT_INVALID_REQUEST",
  NOT_FOUND: "SETTLEMENT_NOT_FOUND",
  ALREADY_CANCELLED: "SETTLEMENT_ALREADY_CANCELLED",
  REASON_REQUIRED: "SETTLEMENT_REASON_REQUIRED",
  MORE_THAN_PENDING: "SETTLEMENT_MORE_THAN_PENDING",
});

const SETTLEMENT_MODES = Object.freeze([
  { value: "UPI", label: "UPI", clearingAccount: "UPI_CLEARING" },
  { value: "CARD", label: "Card machine", clearingAccount: "CARD_CLEARING" },
]);

const MODE_BY_VALUE = new Map(SETTLEMENT_MODES.map((mode) => [mode.value, mode]));

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** A number, or null when there isn't one. `Number(null)` is 0, so absence is checked first. */
const amountOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * What each clearing account still holds, as at a date, for one shop.
 *
 * `je.status` is deliberately not filtered: a reversal pair nets to nothing, and excluding the
 * reversed original would leave the reversal standing alone and double the correction (PR #119).
 */
const PENDING_SETTLEMENT_SQL = `
  SELECT la.system_key,
         COALESCE(SUM(jel.debit_paise - jel.credit_paise), 0)::BIGINT AS balance_paise,
         MIN(je.transaction_date)::text AS oldest_date
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key IN ('UPI_CLEARING', 'CARD_CLEARING')
    AND ($1::date IS NULL OR je.transaction_date <= $1::date)
    AND ($2::integer IS NULL OR je.branch_id = $2::integer)
    AND je.company_id IS NOT DISTINCT FROM $3
  GROUP BY la.system_key`;

/**
 * Money taken by UPI and by card that the bank has not been told about yet.
 *
 * Every mode is answered even when it has no lines at all, so the screen can say "nothing pending"
 * rather than leaving a mode out, which reads as a mode the shop does not use.
 */
const readPendingSettlement = async (client, { branchId = null, companyId = null, asAt = null } = {}) => {
  const result = await client.query(PENDING_SETTLEMENT_SQL, [asAt, branchId, companyId ?? null]);
  const byKey = new Map(result.rows.map((row) => [row.system_key, row]));
  return SETTLEMENT_MODES.map((mode) => {
    const row = byKey.get(mode.clearingAccount);
    return {
      mode: mode.value,
      label: mode.label,
      clearingAccount: mode.clearingAccount,
      pendingAmount: Math.round(Number(row?.balance_paise || 0)) / 100,
      oldestDate: row?.oldest_date || null,
      hasEntries: Boolean(row),
    };
  });
};

/**
 * Read a settlement out of a request.
 *
 * Returns `{ error }` with the owner's own wording, or the three figures. The net is computed,
 * never read: see the file note.
 */
const readSettlement = (body = {}) => {
  const mode = String(body.settlement_mode || "").trim().toUpperCase();
  if (!MODE_BY_VALUE.has(mode)) return { error: "Say whether this is UPI money or card-machine money." };

  const gross = amountOrNull(body.gross_amount);
  if (gross === null || gross <= 0) return { error: "Enter what the gateway settled.", field: "settlement-gross" };

  const charges = amountOrNull(body.charges_amount) ?? 0;
  if (charges < 0) return { error: "The gateway's charge cannot be less than nothing.", field: "settlement-charges" };
  if (charges > gross) {
    return { error: "The gateway's charge cannot be more than the amount it settled.", field: "settlement-charges" };
  }

  return {
    mode,
    grossAmount: round2(gross),
    chargesAmount: round2(charges),
    netAmount: round2(gross - charges),
    label: MODE_BY_VALUE.get(mode).label,
  };
};

/**
 * Is this settlement bigger than what that account is actually holding?
 *
 * A warning, not a refusal: the gateway can settle money from a bill entered late, and the books
 * can be a day behind the bank. What it must never do is pass silently -- a settlement larger than
 * the pending balance pushes a clearing account negative, which on the balance sheet reads as the
 * shop owing the gateway money.
 */
const pendingWarning = ({ pending = [], mode, grossAmount } = {}) => {
  const row = pending.find((entry) => entry.mode === mode);
  if (!row) return "";
  const gross = amountOrNull(grossAmount) ?? 0;
  if (gross <= row.pendingAmount) return "";
  const over = round2(gross - row.pendingAmount);
  return `This is ₹${over.toFixed(2)} more than the ${row.label} money the books are still waiting for. Check the amount: too much here leaves the account showing the shop owes the gateway.`;
};

/** The register: a shop's settlements, newest first, cancelled ones included and saying so. */
const listSettlements = async (client, { branchId = null, limit = 60 } = {}) => {
  const result = await client.query(
    `SELECT ps.*, ps.settlement_date::text AS settlement_date,
            ps.period_from::text AS period_from,
            ps.period_to::text AS period_to,
            u.full_name AS created_by_name,
            c.full_name AS cancelled_by_name
     FROM payment_settlements ps
     LEFT JOIN users u ON u.id = ps.created_by
     LEFT JOIN users c ON c.id = ps.cancelled_by
     WHERE ($1::integer IS NULL OR ps.branch_id = $1::integer)
     ORDER BY ps.settlement_date DESC, ps.id DESC
     LIMIT $2`,
    [branchId, Math.min(Math.max(Number(limit) || 60, 1), 200)]
  );
  return result.rows;
};

/** What the live settlements add up to, by mode. Cancelled ones count nowhere. */
const settlementTotals = (rows = []) => {
  const live = (Array.isArray(rows) ? rows : []).filter(
    (row) => String(row?.settlement_status || "ACTIVE").toUpperCase() !== "CANCELLED"
  );
  const total = (pick) => round2(live.reduce((sum, row) => sum + (amountOrNull(row?.[pick]) ?? 0), 0));
  return {
    settlements: live.length,
    grossTotal: total("gross_amount"),
    chargesTotal: total("charges_amount"),
    netTotal: total("net_amount"),
  };
};

/** Mark one cancelled. Nothing is deleted: the row stays, saying who cancelled it and why. */
const cancelSettlement = async (client, { settlementId, reason, userId = null } = {}) => {
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) {
    return { error: { code: SETTLEMENT_CODES.REASON_REQUIRED, message: "Say why this settlement is being cancelled." } };
  }
  const current = await client.query(
    `SELECT *, settlement_date::text AS settlement_date FROM payment_settlements WHERE id = $1 FOR UPDATE`,
    [settlementId]
  );
  const settlement = current.rows[0];
  if (!settlement) {
    return { error: { code: SETTLEMENT_CODES.NOT_FOUND, message: "This settlement was not found." } };
  }
  if (String(settlement.settlement_status || "ACTIVE").toUpperCase() === "CANCELLED") {
    return { error: { code: SETTLEMENT_CODES.ALREADY_CANCELLED, message: "This settlement is already cancelled." } };
  }
  const saved = await client.query(
    `UPDATE payment_settlements
     SET settlement_status = 'CANCELLED', cancelled_at = CURRENT_TIMESTAMP, cancelled_by = $2, cancellation_reason = $3
     WHERE id = $1
     RETURNING *, settlement_date::text AS settlement_date`,
    [settlementId, userId, cleanReason]
  );
  return { settlement: saved.rows[0] };
};

module.exports = {
  PENDING_SETTLEMENT_SQL,
  SETTLEMENT_CODES,
  SETTLEMENT_MODES,
  cancelSettlement,
  listSettlements,
  pendingWarning,
  readPendingSettlement,
  readSettlement,
  settlementTotals,
};
