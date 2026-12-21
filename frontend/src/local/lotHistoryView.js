/**
 * A lot's history, as the Stock Lot Detail panel shows it.
 *
 * The server answers with the movements and their totals (`backend/lotHistory.js`); this decides
 * what the person reads. Two rules carry over from everywhere else in this layer:
 *
 * - **A failed load is not an empty lot.** "No movements yet" and "we could not ask" are different
 *   sentences, and showing the first when the second is true is the "errors must never render as
 *   zero" rule in its most tempting form -- a lot with nothing against it looks perfectly normal.
 * - **A balance the movements do not explain is said out loud**, with the reason beside it when
 *   there is one (returns or waste saved before FroozERP recorded which lot they touched).
 */

export const LOT_HISTORY_STATE = Object.freeze({
  IDLE: "idle",
  LOADING: "loading",
  FAILED: "failed",
  LOADED: "loaded",
});

const MOVEMENT_LABELS = Object.freeze({
  ARRIVED: "Came in",
  SOLD: "Sold",
  RETURNED: "Returned",
  WASTE: "Waste",
  ADJUSTED: "Adjusted",
});

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** The quantity as it should be read: `+` into the lot, `-` out of it, and a cancelled row as 0. */
export const movementQuantity = (movement = {}) => {
  if (movement.counted === false) return 0;
  const quantity = Math.abs(number(movement.quantity));
  return movement.direction === "OUT" ? -quantity : quantity;
};

/**
 * One table row per movement: the words, the signed quantity, and a tone the table can colour by.
 *
 * A cancelled row keeps its quantity in `quantity` so the person can see what the cancelled bill
 * was for, and carries `counted: false` so the row can be struck through. `signedQuantity` is what
 * the arithmetic used, which is 0 for those.
 */
export const lotMovementRows = (movements = []) => (Array.isArray(movements) ? movements : []).map((movement, index) => ({
  key: `${movement?.kind || "MOVE"}-${movement?.reference || index}-${index}`,
  kind: movement?.kind || "",
  label: MOVEMENT_LABELS[movement?.kind] || movement?.kind || "Movement",
  date: movement?.date || "",
  quantity: Math.abs(number(movement?.quantity)),
  signedQuantity: movementQuantity(movement),
  direction: movement?.direction === "OUT" ? "OUT" : "IN",
  counted: movement?.counted !== false,
  rate: movement?.rate === null || movement?.rate === undefined ? null : number(movement.rate),
  amount: movement?.amount === null || movement?.amount === undefined ? null : number(movement.amount),
  reference: movement?.reference || "",
  party: movement?.party || "",
  by: movement?.by || "",
  note: movement?.note || "",
}));

/**
 * The line under the table: does the trail explain the lot's balance?
 *
 * `{ settled, text }`. `settled` is true only when the difference is exactly nothing, because a lot
 * whose movements are 90 kg short of its balance is the one thing this panel exists to surface.
 */
export const lotBalanceCheck = (history = {}, formatQuantity = (value) => String(value)) => {
  const totals = history?.totals || {};
  const difference = number(totals.difference);
  const unit = history?.lot?.unit ? ` ${history.lot.unit}` : "";
  if (difference === 0) {
    return {
      settled: true,
      text: `${formatQuantity(number(totals.inQuantity))}${unit} came in, ${formatQuantity(number(totals.outQuantity))}${unit} went out, `
        + `${formatQuantity(number(totals.remaining))}${unit} left. The entries add up.`,
    };
  }
  const missing = difference > 0 ? "more" : "less";
  return {
    settled: false,
    text: `These entries account for ${formatQuantity(Math.abs(difference))}${unit} ${missing} than the lot actually holds `
      + `(${formatQuantity(number(totals.expectedRemaining))}${unit} against ${formatQuantity(number(totals.remaining))}${unit}). `
      + (history?.untrailed?.note || "Check the lot's audit trail for a hand adjustment."),
  };
};

/**
 * What the panel renders, from the load's state and whatever came back.
 *
 * `{ state, rows, balance, message }`. `message` is the sentence to show instead of the table, or
 * `""` when the table is what to show.
 */
export const lotHistoryPresentation = ({ state = LOT_HISTORY_STATE.IDLE, history = null, error = "", formatQuantity } = {}) => {
  if (state === LOT_HISTORY_STATE.LOADING) {
    return { state, rows: [], balance: null, message: "Loading this lot's entries…" };
  }
  if (state === LOT_HISTORY_STATE.FAILED) {
    return {
      state,
      rows: [],
      balance: null,
      // Never "no entries": a lot that could not be read is not a lot that nothing happened to.
      message: error || "This lot's entries could not be loaded. They are on the cloud, so this needs the internet.",
    };
  }
  if (state !== LOT_HISTORY_STATE.LOADED || !history) {
    return { state, rows: [], balance: null, message: "" };
  }
  const rows = lotMovementRows(history.movements);
  return {
    state,
    rows,
    balance: lotBalanceCheck(history, formatQuantity),
    message: rows.length === 0 ? "Nothing has been recorded against this lot yet." : "",
  };
};
