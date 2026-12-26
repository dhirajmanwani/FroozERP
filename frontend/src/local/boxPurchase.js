/**
 * Buying by the box or carton.
 *
 * Owner, 26 Dec 2026: "koi koi poore cartoon ka b hota he jese 1 box elaichi kela 1150 ka hota he
 * ... jitni quantity he aur jitna weight he (agar he toh) us hisab se rate apne aap calculate hokr
 * 115 hojaye." The mandi quotes the box, not the kilo, and the books need the kilo.
 *
 * The formula he gave, in his order:
 *
 *   weight of one box x rate per unit = the amount of one box
 *   that amount x how many boxes      = the line's amount
 *
 * So the line that is saved is an ordinary one -- quantity in the product's own unit and a rate per
 * that unit -- worked out here before it is added to the bill. Nothing downstream (stock, lots,
 * cost, reports) learns about boxes, which is the point: a box is how the price was quoted, not a
 * second way of holding stock.
 *
 * Weight is optional ("agar he toh"). Without it a box is itself the unit: 3 boxes at Rs 1150 is a
 * quantity of 3 at a rate of 1150. With it the quantity is the kilos inside every box together.
 *
 * Either money box may be the one he knows. The price of one box gives the rate per unit; a rate
 * per unit gives the price of one box. Whichever is typed, the other is worked out, and the price
 * of one box wins when both are.
 *
 * A rate is money, so it is kept to 2 decimals. 1150 over 9.5 kg is 121.0526..., and a bill written
 * at 121.05 is not 1150 any more. `roundingNote` says so in paise rather than letting the figure
 * quietly differ from the supplier's bill.
 *
 * ## Pieces, and a carton of boxes (owner, 26 Dec 2026)
 *
 * "jo unit piece me he vo b boxes me aate he -- dragon 20 piece ek box me aate he, kiwi 12 box ek
 * cartoon me aata he, pr jb purchase krte he toh poore box/cartoon ko krte he."
 *
 * So a pack is one of three things, and the same arithmetic covers all three:
 *
 *   LOOSE    the quantity is typed as it always was; this helper is not used
 *   BOX      one box holds N of the product's own unit (10 Kg, or 20 Piece)
 *   CARTON   one carton holds N boxes, and each box holds M of the unit
 *
 *   units in one pack = (boxes per carton, for a carton) x (what one box holds)
 *   quantity          = how many packs x units in one pack
 *   rate per unit     = price of one pack / units in one pack
 *
 * What one box holds is optional in every case: a box nobody weighs is itself the unit, exactly as
 * before. A carton still needs its boxes-per-carton -- that is what makes it a carton.
 */

const QUANTITY_DECIMALS = 3;

const finiteOrNaN = (value) => {
  if (value === null || value === undefined) return Number.NaN;
  if (typeof value === "string" && value.trim() === "") return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

const isBlank = (value) => value === null || value === undefined || (typeof value === "string" && value.trim() === "");

const roundTo = (value, decimals) => {
  const factor = 10 ** decimals;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + Number.EPSILON) * factor)) / factor;
};

const roundMoney = (value) => roundTo(value, 2);
const roundQuantity = (value) => roundTo(value, QUANTITY_DECIMALS);

/** A number as an input box wants it: no trailing zeros, no exponent. */
const inputText = (value, decimals) => {
  if (!Number.isFinite(value)) return "";
  const fixed = roundTo(value, decimals).toFixed(decimals);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
};

const refusal = (message, field) => ({
  ready: false,
  error: message,
  errorField: field || null,
  missing: null,
  boxes: null,
  weightPerBox: null,
  pricePerBox: null,
  ratePerUnit: null,
  quantity: null,
  rate: null,
  quantityInput: "",
  rateInput: "",
  perBoxAmount: null,
  amount: null,
  exactAmount: null,
  roundingNote: null,
});

const waiting = (message, field) => ({ ...refusal(null, null), missing: message, missingField: field || null });

/**
 * One box purchase worked out from what has been typed so far.
 *
 * `ready` is true only when both the quantity and the rate are known; until then `missing` says
 * which box is still empty and nothing should be written into the line. `error` is for a box that
 * cannot be read at all (not a number, zero, negative) -- never a quiet 0.
 */
export const PACK_KIND = Object.freeze({ LOOSE: "LOOSE", BOX: "BOX", CARTON: "CARTON" });

const PACK_WORD = Object.freeze({ [PACK_KIND.BOX]: "box", [PACK_KIND.CARTON]: "carton" });
const PACK_WORD_MANY = Object.freeze({ [PACK_KIND.BOX]: "boxes", [PACK_KIND.CARTON]: "cartons" });

/** "box" or "boxes", "carton" or "cartons". */
export const packWord = (kind, count = 1) => (
  Math.abs(Number(count)) === 1 ? (PACK_WORD[kind] || "") : (PACK_WORD_MANY[kind] || "")
);

/**
 * One pack purchase worked out from what has been typed so far.
 *
 * `ready` is true only when both the quantity and the rate are known; until then `missing` says
 * which box is still empty and nothing should be written into the line. `error` is for a box that
 * cannot be read at all (not a number, zero, negative) -- never a quiet 0.
 */
export const computePackPurchase = ({
  packKind = PACK_KIND.BOX,
  count,
  unitsPerBox,
  boxesPerCarton,
  pricePerPack,
  ratePerUnit,
} = {}) => {
  const kind = packKind === PACK_KIND.CARTON ? PACK_KIND.CARTON : PACK_KIND.BOX;
  const word = PACK_WORD[kind];
  const many = PACK_WORD_MANY[kind];

  const packs = finiteOrNaN(count);
  if (isBlank(count)) return waiting(`Enter how many ${many}.`, "purchase-pack-count");
  if (!Number.isFinite(packs)) return refusal(`How many ${many} is not a number.`, "purchase-pack-count");
  if (packs <= 0) return refusal(`How many ${many} has to be more than 0.`, "purchase-pack-count");

  let boxesInCarton = 1;
  if (kind === PACK_KIND.CARTON) {
    const perCarton = finiteOrNaN(boxesPerCarton);
    if (isBlank(boxesPerCarton)) return waiting("Enter how many boxes are in one carton.", "purchase-pack-boxes");
    if (!Number.isFinite(perCarton)) return refusal("Boxes in one carton is not a number.", "purchase-pack-boxes");
    if (perCarton <= 0) return refusal("Boxes in one carton has to be more than 0.", "purchase-pack-boxes");
    boxesInCarton = perCarton;
  }

  const held = finiteOrNaN(unitsPerBox);
  const hasHeld = !isBlank(unitsPerBox);
  if (hasHeld && !Number.isFinite(held)) return refusal("What one box holds is not a number.", "purchase-pack-units");
  if (hasHeld && held <= 0) return refusal("What one box holds has to be more than 0.", "purchase-pack-units");

  const price = finiteOrNaN(pricePerPack);
  const hasPrice = !isBlank(pricePerPack);
  if (hasPrice && !Number.isFinite(price)) return refusal(`The price of one ${word} is not a number.`, "purchase-pack-price");
  if (hasPrice && price <= 0) return refusal(`The price of one ${word} has to be more than 0.`, "purchase-pack-price");

  const typedRate = finiteOrNaN(ratePerUnit);
  const hasRate = !isBlank(ratePerUnit) && Number.isFinite(typedRate) && typedRate > 0;
  if (!hasPrice && !hasRate) return waiting(`Enter the price of one ${word}.`, "purchase-pack-price");

  // What one box holds is what turns a pack price into a rate. Without it a box is the unit itself,
  // and a carton is simply that many boxes.
  const unitsInBox = hasHeld ? held : 1;
  const unitsPerPack = roundQuantity(boxesInCarton * unitsInBox);
  const exactRate = hasPrice ? price / unitsPerPack : typedRate;
  const rate = roundMoney(exactRate);
  if (!(rate > 0)) return refusal("The rate works out to 0. Check the price and what one box holds.", "purchase-pack-price");

  const perPackAmount = roundMoney(hasPrice ? price : typedRate * unitsPerPack);
  const quantity = roundQuantity(packs * unitsPerPack);
  // What the bill will say, which is the rounded rate times the quantity -- not the ideal product.
  const amount = roundMoney(quantity * rate);
  const exactAmount = roundMoney(packs * perPackAmount);

  return {
    ready: true,
    error: null,
    errorField: null,
    missing: null,
    missingField: null,
    packKind: kind,
    packs,
    boxesPerCarton: kind === PACK_KIND.CARTON ? boxesInCarton : null,
    unitsPerBox: hasHeld ? held : null,
    unitsPerPack,
    pricePerPack: perPackAmount,
    perPackAmount,
    ratePerUnit: rate,
    quantity,
    rate,
    quantityInput: inputText(quantity, QUANTITY_DECIMALS),
    rateInput: inputText(rate, 2),
    amount,
    exactAmount,
    roundingNote: Math.abs(amount - exactAmount) >= 0.005
      ? { billAmount: amount, boxAmount: exactAmount, difference: roundMoney(amount - exactAmount) }
      : null,
  };
};

/** Boxes only, the shape the first version of this screen used. */
export const computeBoxPurchase = ({ boxes, weightPerBox, pricePerBox, ratePerUnit } = {}) => {
  const result = computePackPurchase({
    packKind: PACK_KIND.BOX,
    count: boxes,
    unitsPerBox: weightPerBox,
    pricePerPack: pricePerBox,
    ratePerUnit,
  });
  return {
    ...result,
    boxes: result.ready ? result.packs : null,
    weightPerBox: result.ready ? result.unitsPerBox : null,
    pricePerBox: result.ready ? result.perPackAmount : null,
    perBoxAmount: result.ready ? result.perPackAmount : null,
  };
};

/**
 * The one line under the pack panel: what one pack is, then all the packs. In the owner's own
 * order, and in his own words -- "1 carton = 12 boxes x 20 Piece = 240 Piece".
 *
 * `money` formats currency (the app passes `currency.format`), `quantityText` formats a quantity
 * with its unit.
 */
export const describePackPurchase = (result, { unitName = "", money = (value) => String(value), quantityText } = {}) => {
  if (!result || !result.ready) return "";
  const unit = String(unitName || "").trim();
  const showQuantity = (value) => (typeof quantityText === "function"
    ? quantityText(value)
    : `${inputText(value, QUANTITY_DECIMALS)}${unit ? ` ${unit}` : ""}`);
  const one = packWord(result.packKind, 1);
  const inside = result.packKind === PACK_KIND.CARTON
    ? `${inputText(result.boxesPerCarton, QUANTITY_DECIMALS)} ${packWord(PACK_KIND.BOX, result.boxesPerCarton)}${
      result.unitsPerBox === null ? "" : ` x ${showQuantity(result.unitsPerBox)}`} = ${showQuantity(result.unitsPerPack)}`
    : (result.unitsPerBox === null ? "" : showQuantity(result.unitsPerPack));
  const onePart = inside
    ? `One ${one} = ${inside}, ${money(result.perPackAmount)}`
    : `One ${one} ${money(result.perPackAmount)}`;
  // One pack says it all when only one was bought, so the second sentence is left out rather
  // than repeating the same two figures back at the user.
  const allPart = result.packs === 1
    ? ""
    : `${inputText(result.packs, QUANTITY_DECIMALS)} ${packWord(result.packKind, result.packs)} = ${showQuantity(result.quantity)}, ${money(result.amount)}`;
  const ratePart = `${money(result.rate)}${unit ? ` per ${unit.toLowerCase()}` : ""}`;
  return `${onePart}.${allPart ? ` ${allPart}.` : ""} Rate ${ratePart}.`;
};

/** The boxes-only sentence the first version of this screen showed. */
export const describeBoxPurchase = (result, { unitName = "", money = (value) => String(value), quantityText } = {}) => {
  if (!result || !result.ready) return "";
  const unit = String(unitName || "").trim();
  const showQuantity = (value) => (typeof quantityText === "function"
    ? quantityText(value)
    : `${inputText(value, QUANTITY_DECIMALS)}${unit ? ` ${unit}` : ""}`);
  const boxWord = result.boxes === 1 ? "box" : "boxes";
  const onePart = result.weightPerBox === null
    ? `One box ${money(result.perBoxAmount)}`
    : `One box ${showQuantity(result.weightPerBox)} x ${money(result.rate)} = ${money(result.perBoxAmount)}`;
  const allPart = `${inputText(result.boxes, QUANTITY_DECIMALS)} ${boxWord} = ${showQuantity(result.quantity)}, ${money(result.amount)}`;
  return `${onePart}. ${allPart}.`;
};

/** The paise the bill loses or gains to the rounded rate, said plainly. */
export const describeBoxRounding = (result, { money = (value) => String(value) } = {}) => {
  if (!result || !result.roundingNote) return "";
  const { billAmount, boxAmount } = result.roundingNote;
  return `At ${money(result.rate)} the bill works out to ${money(billAmount)}, not ${money(boxAmount)}.`
    + " The rate is kept to paise, so change the rate or the amount if the supplier's bill differs.";
};
