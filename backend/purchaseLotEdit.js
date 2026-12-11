"use strict";

/**
 * A lot that came from a purchase bill is changed on the bill, not on the lot (3 Dec 2026).
 *
 * The owner changed the supplier of a lot in Product Master > Stock lots and it changed nowhere
 * else: the bill, the supplier's account and every report still named the old firm, because they
 * all read the bill and the lot edit wrote only the lot. It also rewrote the lot's own bill figures
 * (gross, net payable, balance) from quantity x rate, as for an opening-stock lot. "Ek jagah change
 * mtlb har jagah change."
 *
 * So for a lot with a purchase bill, what the bill owns (supplier, lot name, grade, quantity, cost,
 * date) is refused on the lot with the reason and the bill to open; editing the bill rewrites the
 * bill, its lots, the supplier's account and the reports together. The lot keeps what is its own:
 * the sale price and the notes. Opening-stock lots, which have no bill, are edited as before.
 */

const QUANTITY_TOLERANCE = 0.0005;
const MONEY_TOLERANCE = 0.005;

const text = (value) => String(value ?? "").trim();
const given = (value) => value !== undefined && value !== null && text(value) !== "";

const sameNumber = (left, right, tolerance) => {
  if (!given(left) || !given(right)) return false;
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < tolerance;
};

/** Whether this lot came from a purchase bill. */
const lotHasPurchaseBill = (lot) => given(lot?.purchase_id);

/**
 * What the request would change on a bill's lot that only the bill may change, in words, in the
 * order the form shows them. Only the fields the request sends are compared, so a client that sends
 * just the sale price and notes is never refused. Empty for a lot with no bill.
 * `dateKeyOf(value)` turns a stored date into "2026-12-03".
 */
const billOwnedLotChanges = (lot, body = {}, { dateKeyOf = (value) => text(value).slice(0, 10) } = {}) => {
  if (!lotHasPurchaseBill(lot)) return [];
  const changes = [];
  if (body.supplier_id !== undefined) {
    const next = given(body.supplier_id) ? text(body.supplier_id) : "";
    const now = given(lot.supplier_id) ? text(lot.supplier_id) : "";
    if (next !== now) changes.push("supplier");
  }
  const nextName = body.lot_name !== undefined ? body.lot_name : body.lot_number;
  if (given(nextName) && text(nextName) !== text(lot.lot_name || lot.batch_no)) changes.push("lot name");
  const nextGrade = body.lot_size !== undefined ? body.lot_size : body.size_grade;
  if (nextGrade !== undefined && text(nextGrade) !== text(lot.lot_size)) changes.push("grade");
  if (given(body.purchase_qty) && !sameNumber(body.purchase_qty, lot.purchase_qty, QUANTITY_TOLERANCE)) changes.push("quantity");
  const nextRate = given(body.purchase_rate) ? body.purchase_rate : body.opening_cost;
  if (given(nextRate)
    && !sameNumber(nextRate, lot.purchase_rate, MONEY_TOLERANCE)
    && !sameNumber(nextRate, lot.effective_cost_per_unit, MONEY_TOLERANCE)) changes.push("cost price");
  const nextDate = given(body.opening_stock_date) ? body.opening_stock_date : body.purchase_date;
  if (given(nextDate) && given(lot.purchase_date) && text(nextDate).slice(0, 10) !== dateKeyOf(lot.purchase_date)) changes.push("stock date");
  return changes;
};

const listWords = (words) => (words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);

/** The 409 body for such a request, or null when nothing the bill owns would change. */
const billOwnedLotRefusal = (lot, body = {}, options = {}) => {
  const changes = billOwnedLotChanges(lot, body, options);
  if (changes.length === 0) return null;
  return {
    code: "LOT_FROM_PURCHASE_BILL",
    purchase_id: lot.purchase_id,
    fields: changes,
    message: `This lot came from purchase bill #${lot.purchase_id}, so its ${listWords(changes)} can only be changed on the bill (Purchases > All purchases > Edit). Then the bill, the supplier's account and the reports change together. Nothing was changed.`,
  };
};

/**
 * The 409 body for changing a bill's lot quantity from the stock screen, in the same words as the
 * edit refusal above. Never null for a lot that has a bill, so a caller cannot send an empty body.
 *
 * `billOwnedLotRefusal` compares the fields a request sends and answers null when nothing the bill
 * owns would change -- right for an edit form, wrong for "Add quantity" and "Correct count", where
 * the whole action is a quantity change. Asking it with a figure that happened to match would have
 * returned null and sent it as the response body.
 *
 * The second sentence is the owner's correction, 11 Dec 2026: "kabhi kabhi jo maal zyda aata he vo
 * return kr dete he." Returning goods the supplier over-sent must take the money off the bill, not
 * only the stock -- there is no purchase-return route here, so doing it as a count correction left
 * the bill asking him to pay for fruit he had sent back. Fruit that spoiled is the other case, and
 * belongs in a waste entry, where the stock goes and the supplier is still owed.
 */
const billOwnedQuantityRefusal = (lot) => {
  if (!lotHasPurchaseBill(lot)) return null;
  return {
    code: "LOT_FROM_PURCHASE_BILL",
    purchase_id: lot.purchase_id,
    fields: ["quantity"],
    message: `This lot came from purchase bill #${lot.purchase_id}, so its quantity can only be changed on the bill (Purchases > All purchases > Edit). Then the bill, the supplier's account and the reports change together. If the fruit spoiled or the crate was short and you kept it, record a waste entry instead: the stock goes and the supplier is still owed. Nothing was changed.`,
  };
};

module.exports = { billOwnedLotChanges, billOwnedLotRefusal, billOwnedQuantityRefusal, lotHasPurchaseBill };
