/**
 * What changed on a bill, in one line, so the edit reason writes itself.
 *
 * Owner, 26 Dec 2026: "bill edit ka reason apne aap jo changes kr rha hu uske hisab se entry krde.
 * agr upi se cash me switch kiya toh apne aap reason daal de."
 *
 * The fixed reason list stays (Wrong item or rate, Customer refused, ...), and this adds the one
 * the shop actually wants most of the time: the change itself, in words, as the stored reason. It
 * is only ever offered when something really has changed -- an empty description is no reason at
 * all, and the picker must not offer an empty line that would save as a blank reason.
 *
 * Every sentence names both sides ("from UPI to Cash"), because an edit log that says only what a
 * bill is now cannot be read six months later against a printed copy of what it was.
 */

const text = (value) => String(value ?? "").trim();

const PAYMENT_WORDS = Object.freeze({
  CASH: "Cash",
  UPI: "UPI",
  CARD: "Card",
  BANK_TRANSFER: "Bank transfer",
  CREDIT: "Credit",
  MIXED: "Part payment",
});

export const paymentModeWords = (mode) => PAYMENT_WORDS[text(mode).toUpperCase()] || text(mode) || "—";

const money = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `₹${number.toFixed(2)}`;
};

const quantity = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return String(Number(number.toFixed(3)));
};

const sameMoney = (left, right) => Math.abs(Number(left || 0) - Number(right || 0)) < 0.005;
const sameQuantity = (left, right) => Math.abs(Number(left || 0) - Number(right || 0)) < 0.0005;

const lineKey = (item, index) => text(item?.id) || `${text(item?.product_id)}-${text(item?.inventory_batch_id)}-${index}`;
const lineName = (item) => text(item?.product_name) || "an item";

/** Every change between the bill as it was and the bill as it is now, as plain sentences. */
export const saleEditChanges = (before = {}, after = {}) => {
  const changes = [];

  const wasMode = text(before.paymentMode).toUpperCase();
  const nowMode = text(after.paymentMode).toUpperCase();
  if (wasMode !== nowMode) changes.push(`Payment changed from ${paymentModeWords(wasMode)} to ${paymentModeWords(nowMode)}`);

  const wasCustomer = text(before.customerName);
  const nowCustomer = text(after.customerName);
  if (wasCustomer !== nowCustomer) changes.push(`Customer changed from ${wasCustomer || "—"} to ${nowCustomer || "—"}`);

  const wasDate = text(before.billDate);
  const nowDate = text(after.billDate);
  if (wasDate !== nowDate) changes.push(`Bill date changed from ${wasDate || "—"} to ${nowDate || "—"}`);

  if (!sameMoney(before.invoiceDiscount, after.invoiceDiscount)) {
    changes.push(`Bill discount changed from ${money(before.invoiceDiscount || 0)} to ${money(after.invoiceDiscount || 0)}`);
  }

  const beforeItems = Array.isArray(before.items) ? before.items : [];
  const afterItems = Array.isArray(after.items) ? after.items : [];
  const beforeByKey = new Map(beforeItems.map((item, index) => [lineKey(item, index), item]));
  const seen = new Set();
  afterItems.forEach((item, index) => {
    const key = lineKey(item, index);
    const old = beforeByKey.get(key);
    if (!old) {
      changes.push(`${lineName(item)} added (${quantity(item.quantity)} at ${money(item.selling_rate)})`);
      return;
    }
    seen.add(key);
    if (!sameQuantity(old.quantity, item.quantity)) {
      changes.push(`${lineName(item)} quantity changed from ${quantity(old.quantity)} to ${quantity(item.quantity)}`);
    }
    if (!sameMoney(old.selling_rate, item.selling_rate)) {
      changes.push(`${lineName(item)} rate changed from ${money(old.selling_rate)} to ${money(item.selling_rate)}`);
    }
    if (!sameMoney(old.discount_amount, item.discount_amount)) {
      changes.push(`${lineName(item)} discount changed from ${money(old.discount_amount || 0)} to ${money(item.discount_amount || 0)}`);
    }
    if (text(old.inventory_batch_id) !== text(item.inventory_batch_id)) {
      changes.push(`${lineName(item)} lot changed from ${text(old.lot_name) || "—"} to ${text(item.lot_name) || "—"}`);
    }
  });
  for (const [key, item] of beforeByKey) {
    if (!seen.has(key) && !afterItems.some((row, index) => lineKey(row, index) === key)) {
      changes.push(`${lineName(item)} removed (was ${quantity(item.quantity)} at ${money(item.selling_rate)})`);
    }
  }
  return changes;
};

export const SALE_EDIT_SUMMARY_LIMIT = 200;

/**
 * The changes as one stored line, inside the reason column's 200 characters. What does not fit is
 * counted rather than cut in half, so the line never ends mid-figure.
 */
export const describeSaleEdit = (before, after, { limit = SALE_EDIT_SUMMARY_LIMIT } = {}) => {
  const changes = saleEditChanges(before, after);
  if (changes.length === 0) return "";
  let line = "";
  let used = 0;
  for (const change of changes) {
    const next = used === 0 ? change : `${line}; ${change}`;
    const rest = changes.length - used - 1;
    const tail = rest > 0 ? ` and ${rest} more change${rest === 1 ? "" : "s"}` : "";
    if (next.length + tail.length > limit) break;
    line = next;
    used += 1;
  }
  if (used === 0) {
    // Even the first change does not fit: say how many there were rather than half a sentence.
    return `${changes.length} change${changes.length === 1 ? "" : "s"} on this bill`;
  }
  const rest = changes.length - used;
  return rest > 0 ? `${line} and ${rest} more change${rest === 1 ? "" : "s"}` : line;
};
