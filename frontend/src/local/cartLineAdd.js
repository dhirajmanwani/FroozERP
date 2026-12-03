import { isWeighedUnit, scaleQuantityFor } from "./weighingScale.js";

/**
 * "+" beside a bill line's quantity (owner, 3 Dec 2026): the customer brings another bag of the same
 * fruit, and picking the product and its lot again for it was "matha pachi". The "+" opens a small
 * box under the line; what is typed there is added to the line, on the same lot and at the same rate.
 *
 * A kg item takes a weight with up to 3 decimals; with a steady, unused scale weight the box starts
 * at it. A piece, dozen or box item adds whole units and starts at 1. Stock, orders' holds and the
 * lot's balance are still checked where every quantity is (`updateCartItem` in App.jsx).
 */

const roundQuantity = (value) => Math.round(value * 1000) / 1000;
const ADD_TEXT = /^\d+(\.\d+)?$/;

/** What the box starts at: the pan's weight for a kg item when one is ready, 1 for a counted one. */
export const lineAddStart = ({ unit, scaleView = null, takenReadingId = null } = {}) => {
  if (!isWeighedUnit(unit)) return "1";
  const weight = scaleQuantityFor(unit, scaleView, takenReadingId);
  return weight === null ? "" : String(weight);
};

/**
 * The line's quantity after adding `added` to `existing`: `{ ok: true, before, added, quantity }`,
 * or `{ ok: false, message }` in words for the box.
 */
export const lineAddQuantity = ({ existing = 0, added = "", unit = "" } = {}) => {
  const typed = String(added ?? "").trim();
  const weighed = isWeighedUnit(unit);
  if (!typed) return { ok: false, message: weighed ? "Type the kg to add." : "Type how many to add." };
  if (!ADD_TEXT.test(typed)) return { ok: false, message: "Type a number, like 1.250." };
  const amount = Number(typed);
  if (!(amount > 0)) return { ok: false, message: "Type more than zero." };
  if (!weighed && !Number.isInteger(amount)) return { ok: false, message: "This item is sold whole: type 1, 2, 3 ..." };
  if (weighed && (typed.split(".")[1] || "").length > 3) return { ok: false, message: "Up to 3 decimals: 1.250 kg." };
  const current = Number(existing);
  const before = roundQuantity(Number.isFinite(current) && current > 0 ? current : 0);
  return { ok: true, before, added: roundQuantity(amount), quantity: roundQuantity(before + amount) };
};
