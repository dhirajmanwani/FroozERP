/**
 * The bank reconciliation card's logic, away from App.jsx so it can be tested.
 *
 * The screen answers one question: does the bank's balance agree with the books, and if not, why?
 * The books can produce every figure but one -- what the bank statement actually says -- so that is
 * the only thing the card asks for. Everything else is read and ticked.
 *
 *     books balance  -  not yet cleared  =  what the bank should show
 *     that            -  statement balance =  the difference that needs explaining
 */

const finite = (value) => {
  // `Number(null)` and `Number("")` are both 0, and a balance nobody typed is not a balance of zero.
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const money = (value) => `₹${Number(value).toFixed(2)}`;

/** The four states the card can be in. A failed load is its own state and never reads as "agrees". */
export const RECONCILIATION_STATE = Object.freeze({
  LOADING: "LOADING",
  FAILED: "FAILED",
  NO_STATEMENT: "NO_STATEMENT",
  CHECKED: "CHECKED",
});

export const reconciliationState = (payload, { status } = {}) => {
  if (String(status || "").toLowerCase() === "failed") return RECONCILIATION_STATE.FAILED;
  if (!payload || !Array.isArray(payload.lines)) return RECONCILIATION_STATE.LOADING;
  if (finite(payload.statementBalance) === null) return RECONCILIATION_STATE.NO_STATEMENT;
  return RECONCILIATION_STATE.CHECKED;
};

/**
 * One sentence saying where the reconciliation stands.
 *
 * "Agrees" is said only when the difference is actually zero. Anything else names the figure,
 * because the difference is the point of the screen, not a detail to be softened.
 */
export const reconciliationHeadline = (payload, { status } = {}) => {
  const state = reconciliationState(payload, { status });
  if (state === RECONCILIATION_STATE.FAILED) {
    return "The bank reconciliation could not be read. Nothing below is a statement of your bank balance.";
  }
  if (state === RECONCILIATION_STATE.LOADING) return "Reading the bank lines from the books.";
  if (state === RECONCILIATION_STATE.NO_STATEMENT) {
    return "Enter the closing balance your bank statement shows, and this will tell you whether it agrees with the books.";
  }
  const difference = finite(payload.difference) ?? 0;
  if (round2(difference) === 0) {
    return "The bank statement agrees with the books to the paisa.";
  }
  const direction = difference > 0
    ? "the books expect more than the statement shows"
    : "the statement shows more than the books expect";
  return `Difference of ${money(Math.abs(difference))} — ${direction}. Tick the lines that have appeared on the statement, and enter anything the bank charged that is not in the books.`;
};

/** The figures, as tiles, in the order the arithmetic runs. */
export const reconciliationTiles = (payload, { status } = {}) => {
  const state = reconciliationState(payload, { status });
  const unknown = state === RECONCILIATION_STATE.FAILED || state === RECONCILIATION_STATE.LOADING;
  const text = state === RECONCILIATION_STATE.FAILED ? "Could not be read" : "Loading";
  const tile = (key, label, value, note) => (
    unknown
      ? { key, label, unknown: true, text, amount: null, note: "" }
      : { key, label, unknown: false, text: "", amount: finite(value), note: note || "" }
  );
  const unclearedCount = Number(payload?.unclearedCount || 0);
  return [
    tile("ledgerBalance", "Bank balance in the books", payload?.ledgerBalance),
    tile(
      "unclearedAmount",
      "Not yet cleared",
      payload?.unclearedAmount,
      unclearedCount === 1 ? "1 line not ticked" : `${unclearedCount} lines not ticked`,
    ),
    tile("expectedOnStatement", "Bank should be showing", payload?.expectedOnStatement),
    {
      ...tile("statementBalance", "Your bank statement says", payload?.statementBalance),
      ...(state === RECONCILIATION_STATE.NO_STATEMENT
        ? { unknown: true, text: "Not entered yet", amount: null }
        : {}),
    },
    {
      ...tile("difference", "Difference", payload?.difference),
      ...(state === RECONCILIATION_STATE.NO_STATEMENT
        ? { unknown: true, text: "Needs the statement balance", amount: null }
        : {}),
    },
  ];
};

/** Why the statement balance cannot be saved yet, or an empty message when it can. */
export const saveRefusal = (draft = {}, payload = null) => {
  if (!payload || !Array.isArray(payload.lines)) {
    return { message: "The books could not be read, so there is nothing to agree with yet.", field: null };
  }
  if (!String(draft.statement_date || "").trim()) {
    return { message: "Enter the date your bank statement closes on.", field: "reconciliation-date" };
  }
  if (finite(draft.statement_balance) === null) {
    return { message: "Enter the closing balance your bank statement shows.", field: "reconciliation-balance" };
  }
  return { message: "", field: null };
};

/** The bank lines, as rows a table can show. */
export const bankLineRows = (payload) => (
  (Array.isArray(payload?.lines) ? payload.lines : []).map((line) => ({
    lineId: line.lineId,
    transactionDate: line.transactionDate || null,
    voucherNo: line.voucherNo || "",
    voucherType: line.voucherType || "",
    narration: line.narration || "",
    amountIn: finite(line.amountIn) ?? 0,
    amountOut: finite(line.amountOut) ?? 0,
    cleared: Boolean(line.cleared),
    clearedOn: line.clearedOn || null,
    statusLabel: line.cleared ? "On statement" : "Not yet",
  }))
);

/** The saved reconciliations, newest first, as rows. */
export const reconciliationRows = (register = []) => (
  (Array.isArray(register) ? register : []).map((row) => {
    const agreed = String(row?.reconciliation_status || "OPEN").toUpperCase() === "AGREED";
    return {
      id: row?.id,
      statementDate: row?.statement_date || null,
      statementBalance: finite(row?.statement_balance),
      ledgerBalance: finite(row?.ledger_balance),
      unclearedAmount: finite(row?.uncleared_amount) ?? 0,
      differenceAmount: finite(row?.difference_amount) ?? 0,
      notes: row?.notes || null,
      agreed,
      statusLabel: agreed ? "Agreed" : "Open",
      agreedByName: row?.agreed_by_name || null,
    };
  })
);
