/**
 * Words and figures for the counter screens: POS, Sale Returns, Orders and the Dashboard.
 *
 * Display decisions only. Nothing here changes what is billed, saved or sent; it decides what a
 * cashier reads, so that a tile says its stock once with its unit, a refusal names the lot and the
 * unit, and a count agrees with its noun. Kept out of App.jsx so each rule is tested on its own
 * (`counterScreens.test.mjs`).
 */
import { MISSING_VALUE, finiteOrNull, unitDisplayName } from "./productMaster.js";

const text = (value) => (value === null || value === undefined ? "" : String(value)).trim();

/** "1 lot", "4 lots", "0 lots". */
export const countPhrase = (count, one, many = `${one}s`) => {
  const number = finiteOrNull(count);
  if (number === null) return `${MISSING_VALUE} ${many}`;
  return `${number.toLocaleString("en-IN")} ${number === 1 ? one : many}`;
};

/** A quantity as the counter reads it: up to 3 decimals, no trailing zeros ("68", "0.75"). */
export const counterQuantity = (value) => {
  const number = finiteOrNull(value);
  if (number === null) return MISSING_VALUE;
  return number.toLocaleString("en-IN", { maximumFractionDigits: 3 });
};

/** "68 Kg", "0.75 Kg", "6 Piece"; a blank unit is left off, never invented. */
export const counterQuantityWithUnit = (value, unit) => {
  const quantity = counterQuantity(value);
  if (quantity === MISSING_VALUE) return MISSING_VALUE;
  const unitName = unitDisplayName(unit);
  return unitName === MISSING_VALUE ? quantity : `${quantity} ${unitName}`;
};

/**
 * The one stock line on a POS tile: "68 Kg · 4 lots". It replaced four chips that said the same
 * stock twice ("Stock: 68", "68 in stock"), the unit on its own ("Unit: KG") and the lot count.
 */
export const posTileStockLine = ({ stock, unit, lotCount } = {}) => (
  `${counterQuantityWithUnit(stock, unit)} · ${countPhrase(lotCount, "lot")}`
);

/**
 * A tile's rate: "₹30.00 / Piece", or a range with an en dash, "₹170.00–₹180.00 / Kg". `format`
 * is the app's rupee formatter. An unknown rate is a dash, never ₹0.
 */
export const posRateLabel = ({ min, max, unit, format = (value) => String(value) } = {}) => {
  const low = finiteOrNull(min);
  const high = finiteOrNull(max);
  if (low === null || low <= 0) return MISSING_VALUE;
  const unitName = unitDisplayName(unit);
  const per = unitName === MISSING_VALUE ? "" : ` / ${unitName}`;
  if (high === null || high === low) return `${format(low)}${per}`;
  return `${format(Math.min(low, high))}–${format(Math.max(low, high))}${per}`;
};

/**
 * The lot picker's Size, Unit and rate filters are only worth their row when there is something to
 * choose between: more than one size, or more than one unit. A fruit with one size and one unit
 * (most of them) gets the search box and the list, and the list fits at 1366.
 */
export const shouldShowLotFilters = ({ sizes = [], units = [] } = {}) => (
  (Array.isArray(sizes) ? sizes.length : 0) > 1 || (Array.isArray(units) ? units.length : 0) > 1
);

/**
 * Said when a lot cannot take more: "Only 0.75 Kg more is left in lot Chiku lot 1." The old words
 * ("0.75 more units are available in Lot …") had no unit and called kilos "units".
 */
export const lotShortMessage = ({ more, unit, lotName } = {}) => {
  const left = finiteOrNull(more);
  const name = text(lotName);
  const where = name ? ` in lot ${name}` : " in this lot";
  if (left === null || left <= 0) return `Nothing more is left${where}.`;
  return `Only ${counterQuantityWithUnit(left, unit)} more is left${where}.`;
};

/**
 * Said when the mixed pile cannot take more: "Only 2.5 Kg of Papaya is left to sell."
 *
 * A pile line names no lot, so the refusal must not either -- `lotShortMessage` would say "in this
 * lot" about stock spread across crates. The figure counts only what this button may sell: a crate
 * marked "alag bechna hai" is on the shelf but is not this button's to sell, and quoting it would
 * send a cashier hunting for fruit the till will refuse again (local/loosePileSale.js).
 */
export const pileShortMessage = ({ more, unit, productName } = {}) => {
  const left = finiteOrNull(more);
  const name = text(productName);
  const what = name ? ` of ${name}` : "";
  if (left === null || left <= 0) return `No${what ? ` ${name}` : ""} stock is left to sell.`;
  return `Only ${counterQuantityWithUnit(left, unit)}${what} is left to sell.`;
};

/** Orders: "1 order needs checking." / "3 orders need checking." */
export const ordersNeedCheckingText = (count) => {
  const number = finiteOrNull(count) ?? 0;
  return number === 1 ? "1 order needs checking." : `${number.toLocaleString("en-IN")} orders need checking.`;
};

/** What Orders says once an order is written down. */
export const orderSavedText = ({ orderNo = "", customerName = "" } = {}) => {
  const number = text(orderNo);
  const who = text(customerName);
  return `${number ? `Order ${number}` : "The order"}${who ? ` for ${who}` : ""} is saved. Its stock is set aside.`;
};

/**
 * One bill in Sale Returns' picker: "141126-001 · 14/11/2026 · Walk-in · ₹540.00". `formatDate`
 * and `formatMoney` are the app's own, so the date reads the Indian way and money has its ₹.
 */
export const returnInvoiceOptionLabel = (sale, { formatDate = (value) => text(value), formatMoney = (value) => String(value) } = {}) => {
  const amount = finiteOrNull(sale?.amount);
  return [
    text(sale?.invoice_no) || (text(sale?.id) ? `Bill #${text(sale.id)}` : ""),
    text(sale?.sale_date) ? formatDate(sale.sale_date) : "",
    text(sale?.customer_name) || "Walk-in",
    amount === null ? "" : formatMoney(amount),
  ].filter(Boolean).join(" · ");
};

/** Return history's Items cell: "Apple × 0.5 Kg, Kiwi × 2 Piece". */
export const returnItemsText = (items) => (Array.isArray(items) ? items : [])
  .map((item) => `${text(item?.product_name) || "Item"} × ${counterQuantityWithUnit(item?.return_quantity, item?.unit)}`)
  .join(", ");

/**
 * The saved-bill window's way out. Right after a bill is rung up the cashier's next job is the
 * next customer, so it says "New bill"; opened from anywhere else it is a plain "Close".
 */
export const invoiceCloseLabel = ({ fromPos = false } = {}) => (fromPos ? "New bill" : "Close");

/**
 * The Owner's bill-date hint under POS's Bill Date. Said only when it helps: a Cashier is told the
 * date is locked; an Owner is told only once the date has been moved off today, when it matters.
 */
export const billDateHint = ({ canChange = false, edited = false } = {}) => {
  if (!canChange) return "Bill date is locked for your role.";
  if (edited) return "This bill will carry the date and time above, not now.";
  return "";
};

/**
 * How old a lot is, in the words a cashier can act on.
 *
 * 21 Dec 2026, Dhiraj: "koi sa b lot uth jaa rha he, smjh nhi aa rha he dang se ki konsa lot kab
 * liya hua he, clarity nhi he." The lot picker named a lot and gave its date, and a date alone
 * does not tell anybody which crate is the old one at a glance -- on a fruit counter the age is
 * the whole decision.
 *
 * `""` when the lot carries no date at all: a lot of unknown age must not read as "today", which
 * is the one answer that would send the wrong crate out.
 */
export const lotAgeNote = (date, today = new Date()) => {
  const key = text(date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return "";
  const todayKey = typeof today === "string" ? text(today).slice(0, 10) : today.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayKey)) return "";
  const days = Math.round((Date.parse(`${todayKey}T00:00:00Z`) - Date.parse(`${key}T00:00:00Z`)) / 86400000);
  if (!Number.isFinite(days)) return "";
  if (days < 0) return "dated ahead";
  if (days === 0) return "came in today";
  if (days === 1) return "1 day old";
  return `${days} days old`;
};

/**
 * The mark on the lot that should leave the shelf first.
 *
 * The picker already sorts oldest first, but a sort order is not a sentence, and the top row
 * looked like every other row. Only the oldest row gets it, and only when there is more than one
 * lot to choose between -- a mark on a list of one says nothing.
 */
export const sellFirstMark = ({ index = 0, total = 0 } = {}) => (index === 0 && total > 1 ? "Sell this first" : "");

/** How a lot's age is coloured. */
export const LOT_AGE_TONE = Object.freeze({
  UNKNOWN: "unknown",
  FRESH: "fresh",
  AGEING: "ageing",
  OLD: "old",
});

/**
 * The tone for a lot's arrival date, so the date itself carries the answer.
 *
 * 21 Dec 2026, Dhiraj: "pos bill me lot k andr date highlight kro - aur is tarike se banao ki
 * clarity ho." A date in small grey type under a lot name is read by nobody at a counter with a
 * customer waiting. The date is shown as a chip, and the chip's colour is the age: up to two days
 * fresh, three to six ageing, a week or more old.
 *
 * UNKNOWN covers both a lot with no date and one dated ahead -- neither may be coloured as fresh,
 * because that is the reading that sends the wrong crate out.
 */
export const lotAgeTone = (date, today = new Date()) => {
  const key = text(date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return LOT_AGE_TONE.UNKNOWN;
  const todayKey = typeof today === "string" ? text(today).slice(0, 10) : today.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayKey)) return LOT_AGE_TONE.UNKNOWN;
  const days = Math.round((Date.parse(`${todayKey}T00:00:00Z`) - Date.parse(`${key}T00:00:00Z`)) / 86400000);
  if (!Number.isFinite(days) || days < 0) return LOT_AGE_TONE.UNKNOWN;
  if (days <= 2) return LOT_AGE_TONE.FRESH;
  if (days <= 6) return LOT_AGE_TONE.AGEING;
  return LOT_AGE_TONE.OLD;
};

/**
 * Everything one lot's date chip needs: the date to print, the age in words, the tone, and the
 * title a hover shows. `shown` is false only when this device does not know the lot's date, and
 * then the chip says so instead of being left blank.
 */
export const lotArrivalChip = (date, today = new Date(), { formatDate = (value) => value } = {}) => {
  const key = text(date).slice(0, 10);
  const dated = /^\d{4}-\d{2}-\d{2}$/.test(key);
  const age = lotAgeNote(key, today);
  const tone = lotAgeTone(key, today);
  const label = dated ? text(formatDate(key)) || key : "Date not known";
  return {
    shown: true,
    dated,
    label,
    age,
    tone,
    title: dated ? `Came in ${label}${age ? ` · ${age}` : ""}` : "This lot carries no arrival date on this computer.",
  };
};
