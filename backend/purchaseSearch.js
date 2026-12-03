"use strict";

/**
 * Finding any purchase from one search box (3 Dec 2026). The owner spent a long time looking for one
 * entry across Bills, Purchase History and Earlier purchases, each with its own filters, and
 * `GET /purchases` only ever returned the newest 250 item rows, so an older bill could not be found
 * on Purchases at all. He asked for purchases in one place.
 *
 * `GET /purchases?search=&from=&to=` narrows the list to the bills that match and returns every
 * item row of each (a bill is never cut in half), cancelled ones included so a "lost" entry shows up
 * as cancelled rather than not at all. Without any of the three the route answers as before.
 *
 * The search text matches, case-insensitively and as a substring: the supplier's name and firm,
 * any fruit on the bill, any lot name or grade, the supplier's bill number, and the bill's own
 * number ("12" or "#12"). Dates are the purchase date, both ends included.
 */

const MAX_SEARCH_LENGTH = 80;
/** Bills a search returns at most, newest first; the screen says so when it reaches it. */
const SEARCH_BILL_LIMIT = 200;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const text = (value) => String(value ?? "").trim();

/** The search the request asks for, or null when it asks for none (the plain newest list). */
const readPurchaseSearch = (query = {}) => {
  const search = text(query.search).slice(0, MAX_SEARCH_LENGTH);
  const from = text(query.from);
  const to = text(query.to);
  const badDate = [from, to].find((value) => value && !DATE_KEY.test(value));
  if (badDate) return { error: `The date ${badDate} could not be read. Use YYYY-MM-DD.` };
  if (from && to && from > to) return { error: `The search starts (${from}) after it ends (${to}).` };
  if (!search && !from && !to) return null;
  return { search, from, to };
};

/** `%` and `_` typed by a person are letters, not wildcards. */
const likePattern = (value) => `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;

/**
 * The WHERE clause that picks matching bills, for `purchases p` in this branch. `firstParam` is the
 * number of the first `$n` it may use; the branch id is always the first parameter it adds.
 */
const purchaseSearchClause = (searchRequest, branchId, firstParam = 1) => {
  const params = [branchId];
  const at = () => `$${firstParam + params.length - 1}`;
  const parts = [`p.branch_id = ${at()}`];
  if (searchRequest?.from) {
    params.push(searchRequest.from);
    parts.push(`p.purchase_date >= ${at()}::DATE`);
  }
  if (searchRequest?.to) {
    params.push(searchRequest.to);
    parts.push(`p.purchase_date <= ${at()}::DATE`);
  }
  const search = text(searchRequest?.search);
  if (search) {
    params.push(likePattern(search));
    const pattern = at();
    const fields = [
      `p.supplier_name ILIKE ${pattern}`,
      `p.bill_number ILIKE ${pattern}`,
      `p.lot_name ILIKE ${pattern}`,
      `EXISTS (SELECT 1 FROM suppliers s WHERE s.id = p.supplier_id AND (s.supplier_name ILIKE ${pattern} OR s.firm_name ILIKE ${pattern}))`,
      `EXISTS (SELECT 1 FROM purchase_items si LEFT JOIN products sp ON sp.id = si.product_id
               WHERE si.purchase_id = p.id
                 AND (sp.product_name ILIKE ${pattern} OR si.lot_name ILIKE ${pattern} OR si.lot_size ILIKE ${pattern}))`,
      `EXISTS (SELECT 1 FROM inventory_batches sb WHERE sb.purchase_id = p.id
               AND (sb.lot_name ILIKE ${pattern} OR sb.lot_size ILIKE ${pattern}))`,
    ];
    const billNumber = search.replace(/^#/, "");
    if (/^\d{1,9}$/.test(billNumber)) {
      params.push(Number(billNumber));
      fields.push(`p.id = ${at()}`);
    }
    parts.push(`(${fields.join(" OR ")})`);
  }
  return { sql: parts.join(" AND "), params };
};

module.exports = {
  MAX_SEARCH_LENGTH,
  SEARCH_BILL_LIMIT,
  likePattern,
  purchaseSearchClause,
  readPurchaseSearch,
};
