/**
 * What the counter sells: the mixed pile, and the crates deliberately kept apart from it.
 *
 * 25 Dec 2026. The lot picker was asked for a decision nobody at the counter can make. Dhiraj, on
 * why the hurried tap went wrong: "har lot ka rate aur quality thdi different hoti he" -- and then,
 * on keeping the lots in separate piles so the app could tell them apart: "vo nhi ho skta vrna
 * purana wala maal log lenge hi nhi. Toh usme mix toh krna hi pdhega." Old and new crates go into
 * one pile on purpose, because that is how the old stock sells.
 *
 * Once the fruit is mixed, the lot is genuinely unknowable at the till, so asking for it was the
 * fault. What the shop does instead:
 *
 *  - **The pile.** Tapping a fruit bills it. No lot question, one rate, and the stock comes off the
 *    oldest lot first, spilling into the next lot inside the one bill line (the cloud has always
 *    allocated that way for a line with no lot; the device now does too).
 *  - **A crate kept aside** -- marked "alag bechna hai" -- is not in the pile. It gets its own
 *    button at its own rate, and the pile's button can never take its stock.
 *
 * The pile's rate is the **newest** eligible lot's, falling back to the product's own: the newest
 * crate's rate is the one priced against today's market, and the other way round undersells fruit
 * bought dearer this morning for as long as the old crates last. The same rule, same reasons, is
 * `backend/looseSaleRate.js`; a change belongs in both, and `loosePileSale.test.mjs` pins them to
 * the same answers so a change to one fails the other.
 *
 * Shelf arithmetic only: nothing here bills, saves or sends.
 */
import { canonicalInventoryId } from "./stockInventory.js";
import { LOT_QUALITY_LABELS, lotQualityOf } from "./lotQuality.js";

const text = (value) => (value === null || value === undefined ? "" : String(value)).trim();
const dateKey = (value) => {
  const key = text(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : "";
};

/** What a button on the shelf is. */
export const SHELF_ENTRY = Object.freeze({
  /** The mixed pile: billed with no lot, oldest stock first. */
  PILE: "pile",
  /** One crate, or several of one quality, kept aside and sold at their own rate. */
  SEPARATE: "separate",
});

/**
 * The "alag bechna hai" mark, read off whatever shape the row arrived in.
 *
 * Postgres sends a boolean, the device's snapshot sends a JSON boolean, and a row that travelled as
 * text can say "t" or "1". Anything unrecognised is **not marked**: a crate wrongly left in the pile
 * sells at the pile's rate, which is a visible mistake, while a crate wrongly held out of the pile
 * silently stops the shop selling stock it has.
 */
export const isSeparateLot = (lot) => {
  const raw = lot?.sell_separately ?? lot?.sellSeparately;
  if (raw === true || raw === 1) return true;
  return ["true", "t", "1", "yes"].includes(text(raw).toLowerCase());
};

/** The lots that make up the mixed pile. */
export const pileLots = (lots = []) => (Array.isArray(lots) ? lots : []).filter((lot) => lot && !isSeparateLot(lot));

/** The lots kept aside from it. */
export const separateLots = (lots = []) => (Array.isArray(lots) ? lots : []).filter((lot) => lot && isSeparateLot(lot));

/** Oldest first, undated last -- the order stock leaves the shelf in, on the server and here. */
export const oldestFirst = (lots = [], { dateOf = (lot) => lot?.purchase_date, nameOf = (lot) => lot?.lot_name } = {}) => (
  (Array.isArray(lots) ? lots : [])
    .filter(Boolean)
    .slice()
    .sort((left, right) => {
      const compare = (dateKey(dateOf(left)) || "9999-12-31").localeCompare(dateKey(dateOf(right)) || "9999-12-31");
      if (compare !== 0) return compare;
      return text(nameOf(left)).localeCompare(text(nameOf(right)), undefined, { numeric: true, sensitivity: "base" });
    })
);

/**
 * The rate one kilo off a pile of these lots bills at: the newest lot's own rate when it has one,
 * else the product's. `rateOf` reads a lot's own rate (`temporary_sale_rate`), which is 0 on a lot
 * nobody priced apart -- and 0 is not a rate, it means the lot has none, so the product answers.
 */
export const looseLineRate = ({ lots = [], productRate = 0, rateOf = (lot) => lot?.temporary_sale_rate, dateOf, nameOf } = {}) => {
  const ordered = oldestFirst(lots, { dateOf, nameOf });
  const newest = ordered[ordered.length - 1];
  const rate = Number(rateOf(newest) || 0);
  if (Number.isFinite(rate) && rate > 0) return rate;
  return Number(productRate || 0);
};

/**
 * The buttons one product puts on the shelf: its pile, then each crate kept aside from it.
 *
 * Several kept-aside crates of the **same quality** share one button, oldest first -- two trays of
 * the same premium papaya are one thing to a customer. A kept-aside crate with no quality set
 * cannot share anything, because there is no word to share, so it gets a button of its own named
 * after the lot.
 *
 * A separate button bills **one lot at a time, its oldest**: a line that names a lot takes stock
 * from that lot alone, on the server as on the device. When that crate runs dry the next tap takes
 * the next one. The pile is the only thing that spans lots in a single line, and it can, because it
 * names none.
 *
 * `stock` is only what that button may sell: the pile's figure leaves out every kept-aside crate.
 * A tile saying 40 kg that refuses at 12 is worse than one that says 12.
 */
export const shelfEntriesForProduct = ({
  product,
  lots = [],
  balanceOf = (lot) => Number(lot?.balance_qty ?? lot?.remaining_qty ?? 0),
  rateOf = (lot) => lot?.temporary_sale_rate,
  dateOf = (lot) => lot?.purchase_date,
  nameOf = (lot) => lot?.lot_name,
} = {}) => {
  const sellable = (Array.isArray(lots) ? lots : []).filter(Boolean);
  const productName = text(product?.product_name);
  const productRate = Number(product?.selling_rate ?? product?.sale_rate ?? 0);
  const sumOf = (rows) => rows.reduce((total, lot) => total + Math.max(Number(balanceOf(lot)) || 0, 0), 0);
  const entries = [];

  const pile = pileLots(sellable);
  if (pile.length > 0) {
    entries.push({
      kind: SHELF_ENTRY.PILE,
      key: `pile-${canonicalInventoryId(product?.id)}`,
      label: productName,
      quality: "",
      qualityLabel: "",
      lotId: null,
      lots: oldestFirst(pile, { dateOf, nameOf }),
      lotCount: pile.length,
      stock: sumOf(pile),
      rate: looseLineRate({ lots: pile, productRate, rateOf, dateOf, nameOf }),
    });
  }

  const groups = new Map();
  for (const lot of oldestFirst(separateLots(sellable), { dateOf, nameOf })) {
    const quality = lotQualityOf(lot);
    const key = quality || `lot:${canonicalInventoryId(lot.id)}`;
    const group = groups.get(key) || { quality, lots: [] };
    group.lots.push(lot);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const oldest = group.lots[0];
    const apart = group.quality ? LOT_QUALITY_LABELS[group.quality] : text(nameOf(oldest)) || "Kept aside";
    entries.push({
      kind: SHELF_ENTRY.SEPARATE,
      key: `separate-${canonicalInventoryId(product?.id)}-${key}`,
      label: productName ? `${productName} · ${apart}` : apart,
      quality: group.quality,
      qualityLabel: group.quality ? LOT_QUALITY_LABELS[group.quality] : "",
      // The lot this button bills now: the oldest of its group.
      lotId: canonicalInventoryId(oldest.id),
      lots: group.lots,
      lotCount: group.lots.length,
      stock: sumOf(group.lots),
      // Its own rate, not the pile's, which is the whole point of keeping it aside.
      rate: Number(rateOf(oldest) || 0) > 0 ? Number(rateOf(oldest)) : productRate,
    });
  }
  return entries;
};

/**
 * What the cart line says about where its stock came from. A loose line names no lot because there
 * is none to name; it says how the stock is taken, which is the honest answer and the one a cashier
 * can repeat to a customer.
 */
export const pileLineNote = ({ lotCount = 0 } = {}) => (
  Number(lotCount) > 1 ? "Oldest stock first, across lots" : "Oldest stock first"
);

/**
 * The same thing in the width a cart's Lot column actually has: two words, with the sentence above
 * as the hover. The full sentence wrapped to four lines in that column, which is not a cell a
 * cashier reads at a glance -- and glanceable is the entire point of this change.
 */
export const pileLineTag = () => "Oldest first";
