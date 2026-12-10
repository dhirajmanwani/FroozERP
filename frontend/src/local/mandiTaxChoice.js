// Turning mandi tax off for one bill, or one purchase.
//
// "ek aur chiz mandi tax lagega ya nhi lagega ye optional banao ek tick box laga skte he."
//
// The app decides mandi tax *for* the shop in both places and leaves no way to overrule it. On a
// purchase it comes from rules by origin type -- local fruit at one rate, imported at another. On
// a sale it comes from the shop's settings, the date they took effect, whether the customer is a
// registered one, and whether the product's category is in. Every one of those is a good default
// and none of them is always right: a mandi that waived it this once, a sale that is not really a
// sale, a load that came in under somebody else's bill. The shopkeeper is standing there and knows.
//
// ## One rule, both screens
//
// The tick can only ever take tax away, never add it. It is an exemption, not an override: where
// the rules charge nothing, ticking it changes nothing and unticking it cannot invent a rate. That
// is what makes it safe to leave on a counter screen — the worst a wrong tick can do is undercharge
// a tax the shop then still owes, which is visible in the day's figures, rather than charge a
// customer something the rules never said to.
//
// ## Why it is only offered where it means something
//
// A tick box that does nothing is worse than no tick box: it teaches that the controls on this
// screen are decoration. So it appears only where the rules would otherwise charge, and once
// ticked it stays visible — the rules still say "charge", which is exactly why the exemption has
// to keep showing itself.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

/**
 * Does mandi tax apply after the person has had their say?
 *
 * @param {object} input
 * @param {boolean} input.ruleApplies what the rules decided on their own
 * @param {boolean} input.exempt the tick: "not on this one"
 */
export const mandiTaxApplies = ({ ruleApplies = false, exempt = false } = {}) =>
  ruleApplies === true && exempt !== true;

/** Offer the tick only where the rules would charge; otherwise it is decoration. */
export const offerMandiTaxChoice = ({ ruleApplies = false } = {}) => ruleApplies === true;

export const MANDI_TAX_EXEMPT_LABEL = "No mandi tax on this one";

export const MANDI_TAX_EXEMPT_HINT =
  "Tick this only when mandi tax genuinely does not apply here. It can take the tax off; it can never add tax the rules did not charge.";

/** Said on the totals once it is ticked, so a bill nobody charged tax on says why. */
export const mandiTaxExemptNote = (exempt) => (exempt === true ? "Mandi tax not charged on this one." : "");
