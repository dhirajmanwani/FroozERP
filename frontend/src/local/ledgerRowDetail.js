/**
 * What a ledger row says it was, and which bill it came from (24 Dec 2026).
 *
 * The owner: a customer's or supplier's ledger must show, day by day, what goods went out or came
 * in -- not only the amount -- and opening a row must take him to the bill that made it: the
 * purchase entry for a supplier, the POS bill for a customer.
 *
 * The server sends each ledger row an `item_detail` (one fruit a line, `name qty unit @ rate =
 * amount`) and the document it belongs to (`source_type`, `source_id`). Rows that are money and not
 * goods -- a payment, a receipt, an expense, a balance brought forward -- carry `item_detail` NULL,
 * never an empty string, so "no items on this row" is never read as "a bill with nothing on it".
 *
 * Clubbed rows (the Club Entries box) put several documents on one line. Such a row carries the
 * list in `source_links`, and a line that stands for more than one bill opens none of them: there
 * is no single bill to go to, and opening the wrong one is worse than opening nothing.
 */

/** Documents a ledger row can open. A payment or an expense opens nothing: it has no bill screen. */
const OPENABLE = Object.freeze({
  SALE: { kind: "SALE", label: "Open this bill" },
  PURCHASE: { kind: "PURCHASE", label: "Open this purchase bill" },
});

/**
 * A document id, or null. Ids arrive as numbers from Postgres and as strings through sync, so both
 * are read; anything else (null, "", 0, "abc") is no id at all rather than document 0.
 */
const documentId = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const id = Number(text);
  return id > 0 ? id : null;
};

/** The one document this row was made by, or null. */
export const ledgerRowSource = (row) => {
  const kind = String(row?.source_type || "").trim().toUpperCase();
  const id = documentId(row?.source_id);
  if (!id || !OPENABLE[kind]) return null;
  return { kind: OPENABLE[kind].kind, id };
};

/** `links` with this row's document added once. Used while clubbing rows into one line. */
export const mergeLedgerSources = (links, row) => {
  const current = Array.isArray(links) ? links : [];
  const source = ledgerRowSource(row);
  if (!source) return current;
  if (current.some((link) => link.kind === source.kind && link.id === source.id)) return current;
  return [...current, source];
};

/**
 * The item lines to show under a row's particulars, in order, or [] when the row is money rather
 * than goods. A clubbed row holds the lines of every document it covers.
 */
export const ledgerItemLines = (row) => String(row?.item_detail ?? "")
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);

/**
 * The bill this row opens, with the words for the button, or null when it opens none -- a payment,
 * an expense, a balance brought forward, or a clubbed line covering more than one bill.
 */
export const ledgerDocumentLink = (row) => {
  const links = Array.isArray(row?.source_links) ? row.source_links : null;
  const source = links ? (links.length === 1 ? links[0] : null) : ledgerRowSource(row);
  if (!source || !OPENABLE[source.kind]) return null;
  return { ...source, label: OPENABLE[source.kind].label };
};
