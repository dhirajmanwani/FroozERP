"use strict";

/**
 * Mandi Tax on a sale: when it is in force. Twin of `frontend/src/local/salesMandiTax.js` (what POS
 * and the sale editor show); `salesMandiTax.test.js` keeps the two the same.
 *
 * Settings > Payment & Tax has an "Effective Date" for Sales Mandi Tax. It was saved and never
 * read: switching the tax on charged it on every bill at once, a bill dated before that day
 * included (5 Dec 2026). Now a bill dated before the effective date carries no Mandi Tax. No date
 * set means in force from the day it is switched on, as before.
 */

/** "YYYY-MM-DD" from a date text or Date, or "" when there is none. */
const mandiTaxDateKey = (value) => {
  if (value === null || value === undefined || value === "") return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const pad = (number) => String(number).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
};

/** Is Mandi Tax in force for a bill of `billDate`? True when no effective date is set. */
const salesMandiTaxInEffect = ({ effectiveDate, billDate } = {}) => {
  const from = mandiTaxDateKey(effectiveDate);
  if (!from) return true;
  const day = mandiTaxDateKey(billDate);
  if (!day) return true;
  return day >= from;
};

/**
 * Which categories carry Mandi Tax (5 Dec 2026, owner's choice "har category par tick"). Settings >
 * Payment & Tax lists every category with a "Mandi Tax applies" tick, all ticked to begin with; the
 * unticked ones are kept as `sales_mandi_tax_excluded_categories` ({ id, global_id, category_name }).
 * A line whose product is in an unticked category carries no Mandi Tax. It replaced a "Fruit
 * Products Only / Category configured separately" choice that was saved and never applied.
 *
 * A product names its category by row id on the server and by the cloud global id on a counter, and
 * older products only by the category's name, so all three are tried.
 */
const categoryName = (value) => String(value ?? "").trim().toLowerCase();
const sameId = (left, right) => {
  const a = String(left ?? "").trim();
  return a !== "" && a === String(right ?? "").trim();
};
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const money = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

/** Is this product in one of the unticked categories? */
const productCategoryUntaxed = (product, excluded) => {
  const list = Array.isArray(excluded) ? excluded : [];
  if (!product || list.length === 0) return false;
  const name = categoryName(product.category_name ?? product.category);
  return list.some((category) => (
    sameId(category?.id, product.category_id)
    || sameId(category?.global_id, product.category_id)
    || (name !== "" && name === categoryName(category?.category_name))
  ));
};

/**
 * The bill figures Mandi Tax is worked out on: `{ gross, subtotalAfterItems, invoiceDiscount }`.
 * With every category ticked they are the bill's own, unchanged. Otherwise only the taxed lines
 * count, and the bill discount is shared by value: the taxed lines take
 * bill discount × (their value after item discounts) / (whole bill after item discounts).
 * `lines` are `{ gross, discount, product }`.
 */
const taxableBillFigures = ({ gross, itemDiscount, invoiceDiscount, lines, excluded } = {}) => {
  const list = Array.isArray(excluded) ? excluded : [];
  const wholeGross = money(gross);
  const wholeAfterItems = Math.max(wholeGross - money(itemDiscount), 0);
  if (list.length === 0) return { gross: wholeGross, subtotalAfterItems: wholeAfterItems, invoiceDiscount: money(invoiceDiscount) };
  let taxedGross = 0;
  let taxedDiscount = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    if (productCategoryUntaxed(line?.product, list)) continue;
    taxedGross += money(line?.gross);
    taxedDiscount += money(line?.discount);
  }
  const taxedAfterItems = Math.max(round2(taxedGross - taxedDiscount), 0);
  const share = wholeAfterItems > 0 ? round2(money(invoiceDiscount) * taxedAfterItems / wholeAfterItems) : 0;
  return { gross: round2(taxedGross), subtotalAfterItems: taxedAfterItems, invoiceDiscount: share };
};

module.exports = { mandiTaxDateKey, salesMandiTaxInEffect, productCategoryUntaxed, taxableBillFigures };
