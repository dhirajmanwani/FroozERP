import { finiteOrNull } from "./productMaster.js";
import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";
import { isComboLine } from "./combos.js";
import {
  MISSING,
  PRODUCT_SLAB_TYPES,
  applyLotDiscount,
  compareIds,
  formatRupees,
  lineLotDiscountPart,
  lineProductSlabPart,
  productSlabPerUnit,
  roundMoney,
  unitWord,
} from "./discounts.js";

/**
 * Product slabs (owner, 3 Dec 2026): money off a fruit when the customer takes more of it, set per
 * product by quantity on the bill line ("5 kg or more: 10% off", "10 kg or more: ₹5 off per kg").
 *
 *   - Given by POS on its own, with no approval, and never counted against the cashier's 5%.
 *   - The bill-total discount still applies on top (it did with lot discounts too).
 *   - When a lot discount and a product slab both fit a line, the one that takes more off the line
 *     is given, never both.
 *
 * The matching rules are the shared contract with `backend/discounts.js` (`matchProductSlab`), so
 * the till and the server price a line the same way. Ids are opaque text.
 */

export const roundQuantity = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round((number + Number.EPSILON) * 1000) / 1000 : 0;
};

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const isWeighed = (unit) => text(unit).toUpperCase() === "KG";

/** The upper end of a slab, or null for "and above" (null, blank and 0 all mean no limit). */
export const productSlabMaximum = (slab) => {
  const maximum = finiteOrNull(slab?.max_qty);
  return maximum === null || maximum === 0 ? null : roundQuantity(maximum);
};

const productSlabMinimum = (slab) => roundQuantity(finiteOrNull(slab?.min_qty) ?? 0);

/**
 * Is this slab on this product? A counter's own database names a product by its cloud global id
 * (`product-35`, or a `product-<uuid>` for newer ones), the server's slab list by the row id (35),
 * so both are tried. Matching the row id alone gave no quantity offer on any desktop POS
 * (4 Dec 2026, "grande pomegranate me 20rs/kg ka discount dala ... rate toh vhi ka vhi").
 */
export const productSlabOnProduct = (slab, productId) => (
  inventoryIdsEqual(slab?.product_id, productId) || inventoryIdsEqual(slab?.product_global_id, productId)
);

/** Does this slab fit a line of this product and quantity? Switched-off slabs never do. */
export const productSlabMatches = (slab, productId, quantity) => {
  if (!slab || slab.active === false || !productSlabOnProduct(slab, productId)) return false;
  const qty = finiteOrNull(quantity);
  if (qty === null || qty <= 0) return false;
  const amount = roundQuantity(qty);
  const minimum = productSlabMinimum(slab);
  const maximum = productSlabMaximum(slab);
  return minimum > 0 && minimum <= amount && (maximum === null || amount <= maximum);
};

/**
 * The slab POS gives on a line: of those that fit, the one taking the most off the line at `rate`;
 * a tie goes to the newest id. `{ slab, perUnit, amount }`, or `{ slab: null, perUnit: 0, amount: 0 }`.
 */
export const matchProductSlab = (slabs, { productId, quantity, rate } = {}) => {
  let best = null;
  for (const slab of Array.isArray(slabs) ? slabs : []) {
    if (!productSlabMatches(slab, productId, quantity)) continue;
    const perUnit = productSlabPerUnit(slab, rate);
    if (perUnit === null) continue;
    const amount = roundMoney(perUnit * (finiteOrNull(quantity) ?? 0));
    if (!best || amount > best.amount || (amount === best.amount && compareIds(slab.id, best.slab.id) > 0)) {
      best = { slab, perUnit, amount };
    }
  }
  return best || { slab: null, perUnit: 0, amount: 0 };
};

const NO_SLAB = Object.freeze({
  product_slab_id: null,
  product_slab_type: null,
  product_slab_value: 0,
  product_slab_min_qty: null,
  product_slab_per_unit: 0,
});

/**
 * The price fields POS gives a line by itself at `quantity`: the lot discount or the product slab,
 * whichever takes more off the line (a tie keeps the lot's, as before slabs existed).
 * A SPECIAL_RATE lot takes (base − special) × quantity off.
 */
export const bestLineAutoPrice = ({ baseRate, quantity, lotDiscount = null, productSlabs = [], productId } = {}) => {
  const base = finiteOrNull(baseRate) ?? 0;
  const qty = finiteOrNull(quantity) ?? 0;
  const lot = applyLotDiscount(base, qty, lotDiscount);
  const special = text(lotDiscount?.discount_type).toUpperCase() === "SPECIAL_RATE";
  const lotOff = special ? roundMoney(Math.max(base - lot.sellingRate, 0) * qty) : lot.discountAmount;
  const slab = matchProductSlab(productSlabs, { productId, quantity: qty, rate: base });
  if (slab.slab && slab.amount > lotOff) {
    return {
      selling_rate: base,
      discount_amount: slab.amount,
      lot_discount_id: null,
      lot_discount_type: null,
      lot_discount_value: 0,
      lot_discount_per_unit: 0,
      product_slab_id: slab.slab.id,
      product_slab_type: text(slab.slab.discount_type).toUpperCase(),
      product_slab_value: roundMoney(slab.slab.discount_value),
      product_slab_min_qty: productSlabMinimum(slab.slab),
      product_slab_per_unit: slab.perUnit,
    };
  }
  return {
    selling_rate: lot.sellingRate,
    discount_amount: lot.discountAmount,
    lot_discount_id: lotDiscount?.id ?? null,
    lot_discount_type: lotDiscount?.discount_type ?? null,
    lot_discount_value: lotDiscount ? roundMoney(lotDiscount.discount_value) : 0,
    lot_discount_per_unit: lot.discountPerUnit,
    ...NO_SLAB,
  };
};

/** The rate a line carries when nobody typed one: the special price of its lot offer, else its base rate. */
const autoRateOf = (item) => (text(item?.lot_discount_type).toUpperCase() === "SPECIAL_RATE"
  ? finiteOrNull(item?.lot_discount_value)
  : finiteOrNull(item?.default_selling_rate));

/**
 * A line POS may re-price by itself: a loose line (not a combo's, not an order's agreed price) whose
 * rate nobody typed. Its discount may still carry a cashier's own part on top; that part is kept.
 */
export const lineAutoPriceable = (item) => {
  if (!item || isComboLine(item) || item.keep_price === true) return false;
  const rate = autoRateOf(item);
  return rate !== null && finiteOrNull(item.default_selling_rate) !== null && roundMoney(item.selling_rate) === roundMoney(rate);
};

/** The cashier's own part of a line's discount: what is left after the lot's or the slab's part. */
export const lineOwnDiscount = (item) => Math.max(
  0,
  roundMoney((finiteOrNull(item?.discount_amount) ?? 0) - lineLotDiscountPart(item) - lineProductSlabPart(item)),
);

/**
 * The line at a new quantity, priced again: the bigger of the lot discount and the product slab
 * that fit the new quantity, plus the cashier's own part as it was. Null when the line is not
 * POS's to re-price (`lineAutoPriceable`); the caller then keeps its old behaviour.
 * `quantity` is kept as typed (text), the money from its number.
 */
export const repriceLineQuantity = (item, quantity, { lotDiscount = null, productSlabs = [] } = {}) => {
  if (!lineAutoPriceable(item)) return null;
  const own = lineOwnDiscount(item);
  const best = bestLineAutoPrice({
    baseRate: item.default_selling_rate,
    quantity: finiteOrNull(quantity) ?? 0,
    lotDiscount,
    productSlabs,
    productId: item.product_id,
  });
  return { ...item, ...best, quantity, discount_amount: roundMoney(best.discount_amount + own) };
};

const PRICE_KEYS = ["selling_rate", "discount_amount", "lot_discount_id", "product_slab_id", "product_slab_type", "product_slab_value"];
const samePrice = (left, right) => PRICE_KEYS.every((key) => (
  key === "selling_rate" || key === "discount_amount" || key === "product_slab_value"
    ? roundMoney(left?.[key]) === roundMoney(right?.[key])
    : canonicalInventoryId(left?.[key]) === canonicalInventoryId(right?.[key])
));

/**
 * Brings the cart in line with a fresh slab list (or a fresh lot-discount list, after
 * `reconcileCartLotDiscounts`): every line POS may re-price is priced again at its own quantity.
 * `lotDiscountFor(lotId)` gives the lot's running discount. Returns the new cart and the names of
 * the lines whose price changed, for the note POS shows.
 */
export const reconcileCartProductSlabs = (cart, { lotDiscountFor = () => null, productSlabs = [] } = {}) => {
  const changed = [];
  const next = (Array.isArray(cart) ? cart : []).map((item) => {
    const priced = repriceLineQuantity(item, item?.quantity, { lotDiscount: lotDiscountFor(item?.inventory_batch_id), productSlabs });
    if (!priced || samePrice(item, priced)) return item;
    changed.push(text(item.product_name) || MISSING);
    return priced;
  });
  return { cart: changed.length ? next : cart, changed };
};

/** A slab's claim fields as the server takes them on a bill line (null when the line has none). */
export const productSlabClaim = (item) => (canonicalInventoryId(item?.product_slab_id) === ""
  ? { product_slab_id: null, product_slab_type: null, product_slab_value: 0 }
  : {
    product_slab_id: item.product_slab_id,
    product_slab_type: text(item.product_slab_type).toUpperCase() || null,
    product_slab_value: roundMoney(item.product_slab_value),
  });

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

const formatQty = (value) => {
  const number = finiteOrNull(value);
  if (number === null) return MISSING;
  return String(roundQuantity(number));
};

const PLURAL = { piece: "pieces", box: "boxes", dozen: "dozen", unit: "units" };
/** "5 kg or more", "5 to 10 kg", "12 pieces or more". */
export const describeProductSlabRange = (slab, unit) => {
  const word = unitWord(unit);
  const plural = PLURAL[word] || word;
  const minimum = finiteOrNull(slab?.min_qty);
  const maximum = productSlabMaximum(slab);
  if (maximum === null) return `${formatQty(minimum)} ${minimum === 1 ? word : plural} or more`;
  return `${formatQty(minimum)} to ${formatQty(maximum)} ${plural}`;
};

/** "10% off", "₹5 off per kg". */
export const describeProductSlabOffer = (slab, unit) => {
  const type = text(slab?.discount_type).toUpperCase();
  const value = finiteOrNull(slab?.discount_value);
  if (value === null) return MISSING;
  if (type === "PERCENTAGE") return `${Math.round(value * 100) / 100}% off`;
  if (type === "PER_UNIT_AMOUNT") return `${formatRupees(value)} off per ${unitWord(unit)}`;
  return MISSING;
};

/** "5 kg or more → 10% off". */
export const describeProductSlab = (slab, unit) => `${describeProductSlabRange(slab, unit)} → ${describeProductSlabOffer(slab, unit)}`;

/** The note under a bill line the slab priced: "5 kg+ price: 10% off". */
export const describeLineProductSlab = (item) => {
  if (canonicalInventoryId(item?.product_slab_id) === "") return "";
  const minimum = finiteOrNull(item.product_slab_min_qty);
  const offer = describeProductSlabOffer({ discount_type: item.product_slab_type, discount_value: item.product_slab_value }, item.unit);
  return minimum === null ? `Quantity offer: ${offer}` : `${formatQty(minimum)} ${unitWord(item.unit)}+ offer: ${offer}`;
};

// ---------------------------------------------------------------------------------------------
// The form on the Discounts screen
// ---------------------------------------------------------------------------------------------

export const EMPTY_PRODUCT_SLAB_DRAFT = Object.freeze({
  min_qty: "",
  max_qty: "",
  discount_type: "PERCENTAGE",
  discount_value: "",
  active: true,
});

const QTY_TEXT = /^\d+(\.\d{1,3})?$/;

/**
 * What is wrong with a slab draft, by field, in words. `unit` decides whether quantities may have
 * decimals (kg) or are whole (piece, dozen, box). The server checks the same.
 */
export const validateProductSlabDraft = (draft = {}, { unit = "", rate = null } = {}) => {
  const errors = {};
  const weighed = isWeighed(unit);
  const minText = text(draft.min_qty);
  const maxText = text(draft.max_qty);
  const minimum = finiteOrNull(minText);
  if (!minText) errors.min_qty = `Type the quantity the offer starts at, like ${weighed ? "5 kg" : "12"}.`;
  else if (!QTY_TEXT.test(minText) || minimum === null || minimum <= 0) errors.min_qty = "The starting quantity must be more than 0, up to 3 decimals.";
  else if (!weighed && !Number.isInteger(minimum)) errors.min_qty = "This item is sold whole: the starting quantity is a whole number.";
  if (maxText) {
    const maximum = finiteOrNull(maxText);
    if (!QTY_TEXT.test(maxText) || maximum === null || maximum <= 0) errors.max_qty = "The upper quantity must be more than 0, or left empty for \"and more\".";
    else if (!weighed && !Number.isInteger(maximum)) errors.max_qty = "This item is sold whole: the upper quantity is a whole number.";
    else if (minimum !== null && maximum <= minimum) errors.max_qty = "The upper quantity must be more than the starting one.";
  }
  const type = text(draft.discount_type).toUpperCase();
  const value = finiteOrNull(text(draft.discount_value));
  if (!PRODUCT_SLAB_TYPES.includes(type)) errors.discount_type = "Choose % off or ₹ off per unit.";
  else if (text(draft.discount_value) === "" || value === null || value <= 0) errors.discount_value = "Type the discount, more than 0.";
  else if (type === "PERCENTAGE" && value > 100) errors.discount_value = "A percentage cannot be more than 100%.";
  else if (type === "PER_UNIT_AMOUNT" && finiteOrNull(rate) !== null && finiteOrNull(rate) > 0 && roundMoney(value) >= roundMoney(rate)) {
    errors.discount_value = `${formatRupees(value)} off is not below today's price of ${formatRupees(rate)}. That would give it away.`;
  }
  return errors;
};

/** Two active slabs of one product overlap when some quantity would fit both (ends included). */
export const productSlabsOverlap = (left, right) => {
  if (!left || !right || left.active === false || right.active === false) return false;
  if (!inventoryIdsEqual(left.product_id, right.product_id)) return false;
  const leftMax = productSlabMaximum(left) ?? Number.POSITIVE_INFINITY;
  const rightMax = productSlabMaximum(right) ?? Number.POSITIVE_INFINITY;
  return productSlabMinimum(left) <= rightMax && productSlabMinimum(right) <= leftMax;
};

/** The saved slab a draft would overlap, or null. */
export const findProductSlabOverlap = (draft, slabs, { ignoreId = null } = {}) => (Array.isArray(slabs) ? slabs : [])
  .find((slab) => !(ignoreId !== null && inventoryIdsEqual(slab?.id, ignoreId)) && productSlabsOverlap({ ...draft, active: draft?.active !== false }, slab)) || null;

/** The request body for POST/PUT /product-discount-slabs. */
export const buildProductSlabPayload = (draft = {}) => ({
  product_id: draft.product_id ?? null,
  min_qty: roundQuantity(finiteOrNull(text(draft.min_qty)) ?? 0),
  max_qty: text(draft.max_qty) === "" ? null : roundQuantity(finiteOrNull(text(draft.max_qty)) ?? 0),
  discount_type: text(draft.discount_type).toUpperCase(),
  discount_value: roundMoney(finiteOrNull(text(draft.discount_value)) ?? 0),
  active: draft.active !== false,
});

/** A saved slab back in the form: "5.000" reads as 5. */
export const productSlabDraftFrom = (slab) => {
  const qty = (value) => {
    const number = finiteOrNull(value);
    return number === null || number === 0 ? "" : String(roundQuantity(number));
  };
  const money = (value) => {
    const number = finiteOrNull(value);
    return number === null ? "" : String(roundMoney(number));
  };
  return {
    min_qty: qty(slab?.min_qty),
    max_qty: qty(slab?.max_qty),
    discount_type: text(slab?.discount_type).toUpperCase() || "PERCENTAGE",
    discount_value: money(slab?.discount_value),
    active: slab?.active !== false,
  };
};

/**
 * The slabs grouped under their products for the screen: products by name, each product's slabs
 * by starting quantity, switched-off ones last.
 */
export const groupProductSlabs = (slabs, products = []) => {
  const groups = new Map();
  for (const slab of Array.isArray(slabs) ? slabs : []) {
    const key = canonicalInventoryId(slab?.product_id);
    if (!key) continue;
    if (!groups.has(key)) {
      const product = (Array.isArray(products) ? products : []).find((item) => inventoryIdsEqual(item?.id, key));
      groups.set(key, {
        productId: slab.product_id,
        productName: text(slab.product_name) || text(product?.product_name) || text(product?.name) || MISSING,
        unit: text(slab.unit) || text(product?.unit),
        slabs: [],
      });
    }
    groups.get(key).slabs.push(slab);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      slabs: group.slabs.sort((left, right) => (Number(left.active === false) - Number(right.active === false))
        || productSlabMinimum(left) - productSlabMinimum(right)
        || compareIds(left.id, right.id)),
    }))
    .sort((left, right) => left.productName.localeCompare(right.productName));
};
