// A bill may not be dated before the stock it sells arrived.
//
// ## The defect
//
// POS lets an Owner re-date a bill on purpose (`canPosDateOverride`, with a recorded reason), and
// checkout gates a back-dated or future-dated bill behind a confirmation. Neither gate ever asked
// the one question that decides whether the date is *possible*: was this fruit in the shop that
// day? So a lot bought on the 5th could be sold on a bill dated the 3rd. The bill looks ordinary,
// but stock left the shelf two days before it arrived, and every report built on that date -- the
// day's sales, the lot's margin, the stock on hand on the 3rd -- is wrong from then on, quietly.
//
// ## The rule, and why it refuses rather than warns
//
// The owner chose a refusal over a warning or an Owner override: "stop it, but show me the way
// out". A warning on a counter screen during a sale is read as noise and clicked past, and an
// override that a tired Owner grants at the till is the same hole with a reason attached.
//
// The way out is never blocked, because the refusal names the real mistake. Fruit that arrived on
// the 3rd and was entered on the 5th has a *purchase* with the wrong date, not a bill with the
// wrong date. Correct the purchase and the bill saves immediately -- and the purchase carries the
// corrected date into every report too, which the bill-side override never would.
//
// ## What is deliberately not blocked
//
// - **A lot this device cannot find.** Not knowing is not the same as knowing it is wrong, and a
//   counter must not be stopped by a lookup that failed. The sale proceeds.
// - **A lot with no arrival date at all.** Same reason: the snapshot may legitimately carry none
//   (a lot written before migration 013, or pulled from a server that sends no date).
//
// Both are silence, not evidence, and neither is allowed to refuse a sale.
//
// Pure: no React, no Tauri, no `import.meta`, so `node --test` loads it directly.

import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/** A `YYYY-MM-DD` key, or "" for anything that is not one. Never a guess. */
export const dateKeyOf = (value) => {
  const raw = text(value);
  if (!raw) return "";
  const key = raw.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : "";
};

/**
 * The day a lot arrived in the shop.
 *
 * The same field chain the Inventory screen's BILL date filter uses, kept identical on purpose: a
 * lot that reads as "bought on the 5th" in one place and "bought on the 3rd" in another is worse
 * than either answer alone. `purchase_date` is what the device's own snapshot emits; the first two
 * appear on a cloud-shaped lot, and `created_at` is the last resort.
 */
export const lotArrivalDateKey = (lot) => dateKeyOf(
  lot?.purchase_bill_date || lot?.bill_date || lot?.purchase_date || lot?.created_at
);

const lotLabelOf = (lot) => text(lot?.lot_name || lot?.batch_no || lot?.lot_size || lot?.size_grade);

const describeLine = (line, lot) => ({
  lotId: canonicalInventoryId(line?.inventory_batch_id || line?.lot_id),
  productName: text(line?.product_name || lot?.product_name) || "This item",
  lotLabel: lotLabelOf(lot),
  arrivedOn: lotArrivalDateKey(lot),
});

/**
 * May this bill carry this date?
 *
 * @param {object} input
 * @param {Array<object>} input.lines the cart, each line naming its lot
 * @param {Array<object>} input.lots every lot this device knows (the POS `inventory` list)
 * @param {string} input.billDate the date the bill would carry, any form `dateKeyOf` accepts
 * @returns {{allowed: boolean, billDate: string, floorDate: string, blocking: Array<object>}}
 *   `floorDate` is the earliest date this bill may carry: the latest arrival among the lots that
 *   refuse it. "" when nothing refuses.
 */
export const resolveBillStockDateFloor = ({ lines = [], lots = [], billDate = "" } = {}) => {
  const billKey = dateKeyOf(billDate);
  const lotList = Array.isArray(lots) ? lots : [];
  const blocking = [];
  if (billKey) {
    for (const line of Array.isArray(lines) ? lines : []) {
      const lotId = canonicalInventoryId(line?.inventory_batch_id || line?.lot_id);
      if (!lotId) continue;
      // Canonical comparison on both sides. `String(id)` against `canonicalInventoryId(id)` is the
      // mismatch that silently emptied the Inventory table once; here it would silently stop
      // refusing, which is the same bug wearing the other face.
      const lot = lotList.find((candidate) => inventoryIdsEqual(candidate?.id, lotId));
      if (!lot) continue;
      const arrivedOn = lotArrivalDateKey(lot);
      if (!arrivedOn || arrivedOn <= billKey) continue;
      blocking.push(describeLine(line, lot));
    }
  }
  const floorDate = blocking.reduce((latest, entry) => (entry.arrivedOn > latest ? entry.arrivedOn : latest), "");
  return { allowed: blocking.length === 0, billDate: billKey, floorDate, blocking };
};

const displayDate = (key) => {
  const parsed = dateKeyOf(key);
  if (!parsed) return "";
  const [year, month, day] = parsed.split("-");
  return `${day}/${month}/${year}`;
};

const nameOf = (entry) => (entry.lotLabel ? `${entry.productName} (${entry.lotLabel})` : entry.productName);

/**
 * What the cashier is told. Names the fruit, the day it came in, and the one thing that fixes it.
 *
 * No ids and no field names: the person reading this is at a till with a customer waiting, and the
 * only useful sentence is the one that says what to go and change.
 */
export const billStockDateFloorMessage = (result) => {
  if (!result || result.allowed || result.blocking.length === 0) return "";
  const [first] = result.blocking;
  const others = result.blocking.length - 1;
  const alsoText = others > 0 ? ` (and ${others} more item${others > 1 ? "s" : ""} on this bill)` : "";
  return `${nameOf(first)} came into the shop on ${displayDate(first.arrivedOn)}, after this bill's date of ${displayDate(result.billDate)}${alsoText}. `
    + `A bill cannot be dated before its stock arrived. Date this bill ${displayDate(result.floorDate)} or later — `
    + `or, if the stock really did arrive earlier, correct the purchase's date first and this bill will save.`;
};
