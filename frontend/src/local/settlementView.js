/**
 * The UPI & card settlement card's logic, away from App.jsx so it can be tested.
 *
 * The question this card answers is "where is the money we took by UPI and card?". The books know:
 * a UPI bill debits "UPI Receivable (not yet settled)" and the balance sits there until the gateway
 * pays it into the bank. So the screen shows what is still waiting, and asks for the two facts only
 * a person holds -- what the gateway deposited and what it kept.
 */

/** The two modes, in the order the chart lists their accounts. */
export const SETTLEMENT_MODE_LABELS = Object.freeze({ UPI: "UPI", CARD: "Card machine" });

const finite = (value) => {
  // `Number(null)` and `Number("")` are both 0. A figure nobody typed is not a figure of nothing.
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/**
 * The "still to come" tiles.
 *
 * A failed load says so rather than showing ₹0.00 waiting, which would read as "everything has
 * arrived" -- the exact mistake CLAUDE.md names: an error must never render as a zero.
 */
export const pendingTiles = (payload, { status } = {}) => {
  const failed = String(status || "").toLowerCase() === "failed";
  const rows = Array.isArray(payload?.pending) ? payload.pending : null;
  if (failed || !rows) {
    return Object.keys(SETTLEMENT_MODE_LABELS).map((mode) => ({
      mode,
      label: `${SETTLEMENT_MODE_LABELS[mode]} still to come`,
      unknown: true,
      text: failed ? "Could not be read" : "Loading",
      amount: null,
      oldestDate: null,
    }));
  }
  return rows.map((row) => ({
    mode: row.mode,
    label: `${row.label || SETTLEMENT_MODE_LABELS[row.mode] || row.mode} still to come`,
    unknown: false,
    text: "",
    amount: finite(row.pendingAmount) ?? 0,
    // Only when the books have actually seen money of that kind: "waiting since" on an account
    // that has never been used would be an invented fact.
    oldestDate: row.hasEntries ? row.oldestDate || null : null,
  }));
};

/** What the settlement being typed comes to, and what is wrong with it, if anything. */
export const settlementDraftRefusal = (draft = {}) => {
  if (!SETTLEMENT_MODE_LABELS[String(draft.settlement_mode || "").toUpperCase()]) {
    return { message: "Say whether this is UPI money or card-machine money.", field: "settlement-mode" };
  }
  const gross = finite(draft.gross_amount);
  if (gross === null || gross <= 0) {
    return { message: "Enter what the gateway settled.", field: "settlement-gross" };
  }
  const charges = finite(draft.charges_amount) ?? 0;
  if (charges < 0) return { message: "The gateway's charge cannot be less than nothing.", field: "settlement-charges" };
  if (charges > gross) {
    return { message: "The gateway's charge cannot be more than the amount it settled.", field: "settlement-charges" };
  }
  return { message: "", field: null };
};

/** The deposit the bank will show: gross less the gateway's charge. Null while either is missing. */
export const settlementNet = (draft = {}) => {
  const gross = finite(draft.gross_amount);
  if (gross === null) return null;
  const charges = finite(draft.charges_amount) ?? 0;
  if (charges < 0 || charges > gross) return null;
  return round2(gross - charges);
};

/**
 * A settlement bigger than what that account is holding.
 *
 * A warning, not a refusal -- the gateway can settle a bill entered late, and the books can be a
 * day behind the bank. What it must not do is pass silently: too much here pushes the clearing
 * account negative, which on the balance sheet reads as the shop owing the gateway money. The
 * server carries the same check (`backend/paymentSettlements.js`).
 */
export const overPendingWarning = ({ payload, draft } = {}) => {
  const mode = String(draft?.settlement_mode || "").toUpperCase();
  const rows = Array.isArray(payload?.pending) ? payload.pending : [];
  const row = rows.find((entry) => entry.mode === mode);
  if (!row) return "";
  const gross = finite(draft?.gross_amount);
  const pending = finite(row.pendingAmount) ?? 0;
  if (gross === null || gross <= pending) return "";
  const over = round2(gross - pending);
  return `This is ₹${over.toFixed(2)} more than the ${row.label || SETTLEMENT_MODE_LABELS[mode]} money the books are waiting for. Check the amount.`;
};

/** The register, as rows a table can show. A cancelled settlement is listed, saying so. */
export const settlementRows = (register = []) => (
  (Array.isArray(register) ? register : []).map((row) => {
    const cancelled = String(row?.settlement_status || "ACTIVE").toUpperCase() === "CANCELLED";
    return {
      id: row?.id,
      settlementDate: row?.settlement_date || null,
      mode: row?.settlement_mode || null,
      modeLabel: SETTLEMENT_MODE_LABELS[String(row?.settlement_mode || "").toUpperCase()] || row?.settlement_mode || "",
      grossAmount: finite(row?.gross_amount) ?? 0,
      chargesAmount: finite(row?.charges_amount) ?? 0,
      netAmount: finite(row?.net_amount) ?? 0,
      reference: row?.bank_reference || null,
      remarks: row?.remarks || null,
      cancelled,
      statusLabel: cancelled ? "Cancelled" : "Settled",
      cancellationReason: row?.cancellation_reason || null,
      createdByName: row?.created_by_name || null,
    };
  })
);
