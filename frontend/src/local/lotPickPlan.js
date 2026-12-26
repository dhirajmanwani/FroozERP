/**
 * Which lot a tap at the counter takes, and what the picker may decide on its own.
 *
 * 25 Dec 2026, Dhiraj: "pos me lot select krte wakt abhi b confusion hota he - girak k aane se
 * jaldi jaldi me jo upr hota he lot vo select kr dete he." Arrival dates, a "Sell this first" note
 * and coloured date chips (PRs #141, #142) all told the cashier which crate was the oldest, and a
 * cashier with a customer waiting still taps the first button they see.
 *
 * Asked why the wrong lot is wrong, he said what no label could have fixed: "har lot ka rate aur
 * quality thdi different hoti he. Koi lot achaa hota he kisi ka aur kisi ka lot thda halka aa jata
 * he." The lots are not interchangeable, so the answer is not a better nudge towards one of them:
 *
 *  - nothing is ever preselected while there is a real choice, and Enter does not take "the first
 *    row" -- that keystroke *was* the hurried wrong tap;
 *  - a product with one sellable lot is not a choice at all, and asking it teaches the staff that
 *    this box is tapped through without reading;
 *  - each lot is its own large target led by its rate and its quality, so one tap still finishes a
 *    sale in a rush (the words and colours live in `lotQuality.js` and `counterScreens.js`);
 *  - the oldest crate is still marked, because freshness still matters -- as information, not as a
 *    default, and never for a lot whose date this computer does not hold.
 *
 * Decision only: nothing here bills, saves or sends. Tested in `lotPickPlan.test.mjs`.
 */
import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

const text = (value) => (value === null || value === undefined ? "" : String(value)).trim();
const dateKey = (value) => {
  const key = text(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : "";
};

/** What a tap on a product does next. */
export const LOT_PICK = Object.freeze({
  /** No sellable lot at all: the caller says so and bills nothing. */
  NONE: "none",
  /** One lot and nothing to decide: take `lot` and open no picker. */
  AUTO: "auto",
  /** More than one lot: open the picker and choose nothing. */
  ASK: "ask",
});

const defaultBalanceOf = (lot) => Number(lot?.remaining_qty ?? lot?.balance_qty ?? 0);
const defaultDateOf = (lot) => text(lot?.purchase_date || lot?.opening_date || lot?.created_at || "");
const defaultNameOf = (lot) => text(lot?.lot_name || lot?.batch_no || lot?.lot_no || lot?.id);

/**
 * The oldest **dated** lot that still has stock, for the "Sell this first" mark.
 *
 * An undated lot is never the answer, even when it is the only one -- "sell this first" about a
 * crate of unknown age is the one claim that sends the wrong fruit out. Ties (two crates in on the
 * same day) break by name, so POS and Stock Inventory never mark different rows.
 */
export const oldestSellableLot = (lots = [], { balanceOf = defaultBalanceOf, dateOf = defaultDateOf, nameOf = defaultNameOf } = {}) => {
  let best = null;
  let bestDate = "";
  for (const lot of Array.isArray(lots) ? lots : []) {
    if (!lot) continue;
    if (!(Number(balanceOf(lot)) > 0)) continue;
    const date = dateKey(dateOf(lot));
    if (!date) continue;
    if (!best || date < bestDate || (date === bestDate && nameOf(lot).localeCompare(nameOf(best), undefined, { numeric: true, sensitivity: "base" }) < 0)) {
      best = lot;
      bestDate = date;
    }
  }
  return best;
};

/**
 * What a tap on a product tile should do, given every lot of it that can be sold.
 *
 * `mode` is the owner's POS Lot Selection Mode. "Ask When Multiple Lots Exist" used to open the
 * picker for a product with a single lot as well, which is not multiple, so every sale went
 * through a box with one row in it and a button to tap without reading. MANUAL still asks every
 * time, because asking every time is what it is for.
 */
export const lotPickPlan = ({ lots = [], mode = "ASK_MULTIPLE" } = {}) => {
  const sellable = (Array.isArray(lots) ? lots : []).filter(Boolean);
  if (sellable.length === 0) return { action: LOT_PICK.NONE, lot: null };
  if (String(mode || "").trim().toUpperCase() === "MANUAL") return { action: LOT_PICK.ASK, lot: null };
  if (sellable.length === 1) return { action: LOT_PICK.AUTO, lot: sellable[0] };
  return { action: LOT_PICK.ASK, lot: null };
};

/**
 * The picker's rows: oldest first, undated last, with the oldest dated lot marked.
 *
 * The mark is worked out from the product's own lots, which the caller passes as `oldest`, not
 * from whatever row a search left on top -- the old "Sell this first" sat on the first row of the
 * filtered list, so a search could put it on the newest crate in the shop. Nothing is selected
 * here: `recommended` is deliberately absent from these rows, because there is no recommendation
 * to make between crates of different quality.
 */
export const orderLotsForPicking = (lots = [], { oldest = null, dateOf = defaultDateOf, nameOf = defaultNameOf } = {}) => {
  const oldestId = oldest ? canonicalInventoryId(oldest.id) : "";
  return (Array.isArray(lots) ? lots : [])
    .filter(Boolean)
    .slice()
    .sort((left, right) => {
      const compare = (dateKey(dateOf(left)) || "9999-12-31").localeCompare(dateKey(dateOf(right)) || "9999-12-31");
      if (compare !== 0) return compare;
      return nameOf(left).localeCompare(nameOf(right), undefined, { numeric: true, sensitivity: "base" });
    })
    .map((lot) => ({
      lot,
      sellFirst: Boolean(oldestId) && inventoryIdsEqual(canonicalInventoryId(lot.id), oldestId),
    }));
};

/**
 * What Enter in the picker's search box takes: the one lot left, or nothing.
 *
 * It used to take the first row of the list, which is the hurried wrong tap with a keyboard
 * instead of a finger. Narrowed to one row -- by typing a lot name, a size or "achha" -- Enter is
 * unambiguous and still finishes the sale without the mouse.
 */
export const lotPickEnterTarget = (rows = [], { isSelectable = () => true } = {}) => {
  const usable = (Array.isArray(rows) ? rows : [])
    .map((row) => (row && Object.prototype.hasOwnProperty.call(row, "lot") ? row.lot : row))
    .filter((lot) => lot && isSelectable(lot));
  return usable.length === 1 ? usable[0] : null;
};
