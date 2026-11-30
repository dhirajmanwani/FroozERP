/**
 * Crate and other charges on a supplier's bill.
 *
 * The shop's charge types (Settings > Other Charges) are reused: crates × rate, priced by
 * `buildChargesForBill` in `otherCharges.js` exactly as the POS prices them. The supplier's crate
 * price can differ from what the shop charges a customer, so a purchase line may carry a typed rate
 * per unit (`manualAmount`, recorded as manual).
 *
 * The priced total is added to the bill's other charges, so it is shared across the items by value
 * and lands in the lots' landed cost like freight. The typed "Other charges" box stays its own
 * number: on edit it is recovered as `other_charges − Σ purchase_charges.amount`.
 */

const finiteOrNaN = (value) => {
  if (value === null || value === undefined) return Number.NaN;
  if (typeof value === "string" && value.trim() === "") return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

const roundMoney = (value) => {
  const number = finiteOrNaN(value);
  if (!Number.isFinite(number)) return 0;
  const sign = number < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(number) + Number.EPSILON) * 100)) / 100;
};

/**
 * What the server needs for each priced line: which charge, how many, the measurement that set the
 * rate, and a typed rate per unit when there is one. The server re-prices every line from its own
 * rates; it multiplies `manual_amount` by `quantity`, so a typed line sends the **rate**, not the
 * line's amount.
 */
export const purchaseChargesPayload = (lines) => (Array.isArray(lines) ? lines : []).map((line) => ({
  charge_type_id: line.charge_type_id,
  quantity: line.quantity,
  // A measurement only means something above 0 (a 10 kg crate, an 8 km trip); a typed line's
  // empty box arrives here as 0.
  measurement: finiteOrNaN(line.measurement) > 0 ? Number(line.measurement) : null,
  manual_amount: line.manual ? line.rate : null,
}));

const hasChargeType = (row) => Boolean(row) && row.charge_type_id !== null && row.charge_type_id !== undefined && row.charge_type_id !== "";

/**
 * The panel's selections for a saved purchase's `purchase_charges` rows (edit prefill). A line whose
 * charge type was deleted in Settings has no type to pick; its money stays in the typed box
 * (`typedOtherCharges`) rather than leaving the bill.
 */
export const purchaseChargeSelections = (rows) => (Array.isArray(rows) ? rows : [])
  .filter(hasChargeType)
  .map((row) => ({
    charge_type_id: row.charge_type_id,
    quantity: Number.isFinite(finiteOrNaN(row.quantity)) ? Number(row.quantity) : 1,
    measurement: finiteOrNaN(row.measurement) > 0 ? String(Number(row.measurement)) : "",
    manualAmount: row.manual && Number.isFinite(finiteOrNaN(row.rate)) ? String(roundMoney(row.rate)) : "",
  }));

/**
 * The typed "Other charges" of a saved purchase: its `other_charges` less the charge lines folded
 * into it (only the lines that come back as selections). Never below 0. A purchase with no
 * `purchase_charges` list keeps its whole figure typed.
 */
export const typedOtherCharges = (purchase) => {
  const total = roundMoney(purchase?.other_charges);
  const lines = (Array.isArray(purchase?.purchase_charges) ? purchase.purchase_charges : []).filter(hasChargeType);
  const linesTotal = roundMoney(lines.reduce((sum, line) => {
    const amount = finiteOrNaN(line?.amount);
    return sum + (Number.isFinite(amount) ? amount : 0);
  }, 0));
  return Math.max(0, roundMoney(total - linesTotal));
};

/**
 * The first charge that cannot price itself, as a sentence, or "". A bill is never saved with a
 * charge that silently counts as ₹0.
 */
export const purchaseChargesProblem = (priced) => {
  const refusal = Array.isArray(priced?.refusals) ? priced.refusals[0] : null;
  if (!refusal) return "";
  return refusal.message || "A charge on this bill has no rate. Enter its amount or remove it.";
};
