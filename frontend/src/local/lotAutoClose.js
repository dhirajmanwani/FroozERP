/**
 * The few grams a lot is left holding once the basket is empty — "tol ka farak".
 *
 * A 10 kg papaya lot sells 9.970 kg. The basket is empty, there is nothing left to weigh out of
 * it, and 0.030 kg stands in stock, in POS and in the valuation for ever; the owner, on 25 Dec
 * 2026: "thda thda ekdum minimal count krta he". So a lot of a product sold by the kilo that a
 * bill leaves holding less than `LOT_AUTO_CLOSE_MAX_KG` closes itself — balance 0, out of POS —
 * and the leftover is written off at cost as a weighing difference, which shows as a small loss in
 * the waste reports and the P&L. 300 g is left alone: that is fruit, not a weighing difference.
 *
 * The closing itself is the cloud's, in `autoCloseEmptiedLotsForSale` (`backend/server.js`), inside
 * the bill's own transaction, and it is undone exactly when that bill is edited, cancelled or
 * returned against. This module is the counter's half: the same number, the same words, and the
 * figures for the clean-up of lots that were already holding grams before any of this existed.
 *
 * Items sold by the piece, the box or the dozen are never closed this way. A box is counted, not
 * weighed; 0.03 of one is not a weighing difference, it is a figure somebody should look at.
 */

/**
 * The same 0.05 kg as `LOT_AUTO_CLOSE_MAX_KG` in `backend/server.js`, which is what actually
 * decides. Kept here so a screen can say the rule, and show a leftover as about to go, without
 * asking the cloud. The two must be changed together; `lotAutoClose.test.mjs` reads the backend's
 * constant out of the source so they cannot drift apart unnoticed.
 */
export const LOT_AUTO_CLOSE_MAX_KG = 0.05;

/** Quantities carry 3 decimals. */
const round3 = (value) => Math.round((Number(value) + Number.EPSILON) * 1000) / 1000;

/** Money rounds to 2 decimals. */
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const finiteOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** The one unit a weighing difference can happen in, spelled as the backend spells it. */
export const isWeighedUnit = (unit) => String(unit ?? "").trim().toUpperCase() === "KG";

/**
 * Grams, for words a person reads. 0.03 kg is "30 g"; the rule's own limit is "50 g".
 * Never a long tail of decimals, because the whole point of this is that those are noise.
 */
export const gramsInWords = (kg) => {
  const number = finiteOrNull(kg);
  if (number === null) return "";
  const grams = Math.round(number * 1000);
  return `${grams.toLocaleString("en-IN")} g`;
};

/** "50 g", the limit itself, for a sentence that has to state it. */
export const autoCloseLimitInWords = () => gramsInWords(LOT_AUTO_CLOSE_MAX_KG);

/**
 * Whether this lot is one the system will close: grams left, sold out of (not arrived tiny), sold
 * by the kilo, not cancelled.
 *
 * `openingQty` matters. A lot that *arrived* holding 30 g has sold nothing, and the backend reads
 * `purchase_qty - remaining_qty` as "already used", so closing it would refuse its purchase's
 * cancel for ever. Where the opening quantity is unknown the lot is left alone rather than guessed
 * at — the cloud re-reads the row and decides either way.
 */
export const isAutoCloseLeftover = ({ balance, unit, openingQty, status } = {}) => {
  const left = finiteOrNull(balance);
  if (left === null) return false;
  if (!(round3(left) > 0) || round3(left) > LOT_AUTO_CLOSE_MAX_KG) return false;
  if (!isWeighedUnit(unit)) return false;
  if (String(status ?? "ACTIVE").trim().toUpperCase() === "CANCELLED") return false;
  const opening = finiteOrNull(openingQty);
  if (opening === null) return false;
  return round3(left) < round3(opening);
};

/** The same question off a lot row, whichever of its two shapes the row came in. */
export const lotHasAutoCloseLeftover = (lot, unit) => isAutoCloseLeftover({
  balance: lot?.balance_qty ?? lot?.remaining_qty,
  unit: unit ?? lot?.unit,
  openingQty: lot?.purchase_qty ?? lot?.opening_qty,
  status: lot?.batch_status ?? lot?.status,
});

/**
 * The note a stock row carries while it still holds those grams: what will happen, not a warning.
 * Returns "" for every other lot, so a caller can render it unconditionally.
 */
export const autoCloseLotNote = (lot, unit) => (
  lotHasAutoCloseLeftover(lot, unit)
    ? `${gramsInWords(lot?.balance_qty ?? lot?.remaining_qty)} left — closes itself`
    : ""
);

/**
 * The clean-up figures for the lots that were already holding grams before the rule existed, as
 * `GET /lots/tiny-leftovers` answers them.
 *
 * Reads the server's own count and totals, never the length of the sample list: that list is capped
 * at 50 lots and `more_lots` carries the rest, so counting the rows on screen would under-report a
 * shop with more. A payload that cannot be read at all is an error state of its own, because a
 * clean-up that reports "0 lots" when it could not ask is the exact failure CLAUDE.md names —
 * `Products: 0` beside a non-zero figure is a bug, not an empty result.
 */
export const tinyLeftoverCleanupView = (payload) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      ready: false,
      lotCount: null,
      quantity: null,
      value: null,
      lots: [],
      message: "The leftover grams could not be read just now. Try again in a moment.",
    };
  }
  const lotCount = finiteOrNull(payload.lot_count);
  if (lotCount === null) {
    return {
      ok: false,
      ready: false,
      lotCount: null,
      quantity: null,
      value: null,
      lots: [],
      message: "The leftover grams could not be read just now. Try again in a moment.",
    };
  }
  const quantity = round3(finiteOrNull(payload.total_quantity) ?? 0);
  const value = round2(finiteOrNull(payload.total_value) ?? 0);
  const lots = (Array.isArray(payload.lots) ? payload.lots : []).map((lot) => ({
    ...lot,
    grams: gramsInWords(lot?.quantity),
  }));
  return {
    ok: true,
    ready: lotCount > 0,
    lotCount,
    quantity,
    value,
    lots,
    moreLots: Math.max(Number(finiteOrNull(payload.more_lots) ?? 0), 0),
    message: lotCount > 0
      ? `${lotCount} ${lotCount === 1 ? "lot is" : "lots are"} holding ${gramsInWords(quantity)} in all, worth ₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`
      : "No lot is holding leftover grams. There is nothing to clean up.",
  };
};

/**
 * What the screen says once the clean-up has run. The count comes from the server's own
 * `closed_lot_count`; a run that closed nothing says so in words rather than showing a bare 0.
 */
export const tinyLeftoverCleanupResult = (payload) => {
  const closed = finiteOrNull(payload?.closed_lot_count);
  if (closed === null) {
    return { ok: false, closed: null, message: "The clean-up finished, but the app could not read what it closed. Check the Waste report before running it again." };
  }
  if (closed === 0) {
    return { ok: true, closed: 0, message: "No lot was holding leftover grams, so nothing was closed. Your stock is unchanged." };
  }
  const quantity = round3(finiteOrNull(payload?.total_quantity) ?? 0);
  const value = round2(finiteOrNull(payload?.total_value) ?? 0);
  return {
    ok: true,
    closed,
    message: `${closed} ${closed === 1 ? "lot" : "lots"} closed. ${gramsInWords(quantity)} in all, worth ₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, written off as tol ka farak.`,
  };
};
