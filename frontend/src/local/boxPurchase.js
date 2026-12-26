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
export const computeBoxPurchase = ({ boxes, weightPerBox, pricePerBox, ratePerUnit } = {}) => {
  const boxCount = finiteOrNaN(boxes);
  if (isBlank(boxes)) return waiting("Enter how many boxes.", "purchase-box-count");
  if (!Number.isFinite(boxCount)) return refusal("How many boxes is not a number.", "purchase-box-count");
  if (boxCount <= 0) return refusal("How many boxes has to be more than 0.", "purchase-box-count");

  const weight = finiteOrNaN(weightPerBox);
  const hasWeight = !isBlank(weightPerBox);
  if (hasWeight && !Number.isFinite(weight)) return refusal("The weight of one box is not a number.", "purchase-box-weight");
  if (hasWeight && weight <= 0) return refusal("The weight of one box has to be more than 0.", "purchase-box-weight");

  const price = finiteOrNaN(pricePerBox);
  const hasPrice = !isBlank(pricePerBox);
  if (hasPrice && !Number.isFinite(price)) return refusal("The price of one box is not a number.", "purchase-box-price");
  if (hasPrice && price <= 0) return refusal("The price of one box has to be more than 0.", "purchase-box-price");

  const typedRate = finiteOrNaN(ratePerUnit);
  const hasRate = !isBlank(ratePerUnit) && Number.isFinite(typedRate) && typedRate > 0;

  if (!hasPrice && !hasRate) return waiting("Enter the price of one box.", "purchase-box-price");

  // Weight is what turns a box price into a rate. Without it the box is the unit itself.
  const unitsPerBox = hasWeight ? weight : 1;
  const exactRate = hasPrice ? price / unitsPerBox : typedRate;
  const rate = roundMoney(exactRate);
  if (!(rate > 0)) return refusal("The rate works out to 0. Check the price and the weight.", "purchase-box-price");

  const perBoxAmount = roundMoney(hasPrice ? price : typedRate * unitsPerBox);
  const quantity = roundQuantity(boxCount * unitsPerBox);
  // What the bill will say, which is the rounded rate times the quantity -- not the ideal product.
  const amount = roundMoney(quantity * rate);
  const exactAmount = roundMoney(boxCount * (hasPrice ? price : typedRate * unitsPerBox));

  return {
    ready: true,
    error: null,
    errorField: null,
    missing: null,
    missingField: null,
    boxes: boxCount,
    weightPerBox: hasWeight ? weight : null,
    pricePerBox: perBoxAmount,
    ratePerUnit: rate,
    quantity,
    rate,
    quantityInput: inputText(quantity, QUANTITY_DECIMALS),
    rateInput: inputText(rate, 2),
    perBoxAmount,
    amount,
    exactAmount,
    roundingNote: Math.abs(amount - exactAmount) >= 0.005
      ? { billAmount: amount, boxAmount: exactAmount, difference: roundMoney(amount - exactAmount) }
      : null,
  };
};

/**
 * The sentence under the box panel, in the owner's own order: one box first, then all the boxes.
 * `money` formats currency (the app passes `currency.format`), `quantityText` formats a quantity
 * with its unit.
 */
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
