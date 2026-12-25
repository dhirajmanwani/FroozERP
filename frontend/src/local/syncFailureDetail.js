/**
 * What is stuck in the sync queue, in words a shopkeeper can act on.
 *
 * ## Why this exists
 *
 * The Sync screen said "Sync Failed" and, beside it, "Failed Sync: 1". Nothing anywhere in the
 * product said *which* record or *why*. Not the screen, not Copy Safe Diagnostics, not the
 * cloud's own `GET /api/sync/status`, which counts rejections and returns the count alone. On
 * 25 Dec 2026 one refused record on the shop's laptop cost a morning, and the only way to read
 * the reason was to open SQLite off the machine by hand.
 *
 * That is the failure CLAUDE.md names: a count is not an error state. The reason was never
 * missing -- a refused push already writes the server's own words into `sync_outbox.last_error`
 * -- it simply had nowhere to appear.
 *
 * ## What it does not do
 *
 * It invents nothing. A row the server refused without a reason says exactly that, rather than
 * borrowing a plausible one or rendering an empty line that reads like no problem at all.
 */

/** Queue rows are entity types; these are the words the person uses for them. */
const ENTITY_LABELS = {
  sale: "Bill",
  sale_return: "Sale return",
  purchase: "Purchase",
  purchase_entry: "Purchase",
  product: "Product",
  customer: "Customer",
  supplier: "Supplier",
  customer_order: "Order",
  inventory_lot: "Stock lot",
  stock_arrival: "Stock arrival",
  expense: "Expense",
  payment: "Payment",
  delivery: "Delivery",
  packing: "Packing",
  combo: "Combo",
};

const titleCase = (value) =>
  String(value || "")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word, index) => (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");

export const describeEntity = (entityType) => {
  const key = String(entityType || "").trim().toLowerCase();
  if (!key) return "Record";
  return ENTITY_LABELS[key] || titleCase(key);
};

/**
 * The short name of one stuck record: "Bill SL-2512-004".
 *
 * An id is kept even when it is ugly. It is the only handle the person has when they ring up
 * about it, and a label with no id names a class of record rather than the one that is stuck.
 */
export const describeFailedOperation = (row = {}) => {
  const entity = describeEntity(row.entityType ?? row.entity_type);
  const id = String(row.entityId ?? row.entity_id ?? "").trim();
  return id ? `${entity} ${id}` : entity;
};

/**
 * The reason, or an honest statement that there is none.
 *
 * `last_error` is whatever the cloud said, and the cloud's wording is better than ours: it knows
 * which rule refused the record. We never paraphrase it.
 */
export const describeFailureReason = (row = {}) => {
  const raw = row.reason ?? row.last_error ?? row.lastError ?? "";
  const reason = String(raw || "").trim();
  if (reason) return reason;
  return "The cloud refused this without giving a reason.";
};

/**
 * `true` when a row is held back because the same record changed in two places.
 *
 * A conflict is not a refusal and does not want the same advice: retrying it pushes the same
 * clash again.
 */
export const isConflictRow = (row = {}) =>
  String(row.status ?? "").trim().toLowerCase() === "conflict";

/**
 * One line per stuck record, ready to render.
 *
 * `tries` is kept separate from the sentence so a caller can show it quietly. A row that has been
 * retried forty times is a different problem from one that failed once, and the count is the only
 * thing on the screen that tells them apart.
 */
export const buildFailedOperationLines = (rows = []) => {
  if (!Array.isArray(rows)) return [];
  return rows.map((row, index) => ({
    key: String(row?.entityId ?? row?.entity_id ?? "") + ":" + index,
    title: describeFailedOperation(row),
    reason: describeFailureReason(row),
    conflict: isConflictRow(row),
    tries: Number.isFinite(Number(row?.retryCount ?? row?.retry_count))
      ? Number(row?.retryCount ?? row?.retry_count)
      : 0,
    at: String(row?.lastAttemptAt ?? row?.last_attempt_at ?? row?.createdAt ?? row?.created_at ?? ""),
  }));
};

/**
 * The whole panel's state, decided in one place.
 *
 * Four states, and the third is the one that matters. A device can report a failed count while
 * carrying no detail rows -- an older build on the other side of the bridge, or a queue read that
 * errored. Reporting that as "nothing is wrong" would be the count bug again, one layer down, so
 * it gets a state of its own that says the count and admits the reasons could not be read.
 */
export const resolveFailedSyncPresentation = ({ failedCount = 0, conflictCount = 0, rows = [] } = {}) => {
  const failed = Number.isFinite(Number(failedCount)) ? Number(failedCount) : 0;
  const conflicts = Number.isFinite(Number(conflictCount)) ? Number(conflictCount) : 0;
  const stuck = failed + conflicts;
  const lines = buildFailedOperationLines(rows);

  if (stuck <= 0 && lines.length === 0) {
    return { state: "clear", stuck: 0, lines: [], headline: "" };
  }
  if (lines.length === 0) {
    return {
      state: "unavailable",
      stuck,
      lines: [],
      headline: `${stuck} ${stuck === 1 ? "change is" : "changes are"} stuck, and this build could not read why.`,
    };
  }
  return {
    state: "detailed",
    stuck: Math.max(stuck, lines.length),
    lines,
    headline: `${Math.max(stuck, lines.length)} ${Math.max(stuck, lines.length) === 1 ? "change has" : "changes have"} not reached the cloud. Everything else has.`,
  };
};
