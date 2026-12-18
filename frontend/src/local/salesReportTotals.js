/**
 * Money totals in Report Center's sales and payment reports.
 *
 * - **Card is bank money.** "Total UPI / Bank" counted UPI, BANK and BANK_TRANSFER and left CARD
 *   out, so card takings were in no tile at all.
 * - **Mixed bills split by their payments.** A bill paid partly in cash and partly by UPI carries a
 *   `payments` array; each part goes to its own tile. A row without one falls back to its single
 *   `payment_mode` as before.
 * - **Gross is gross.** "Gross Total" read `gross_total || total_amount`, and the report rows carry
 *   `gross_amount`, so the tile showed the net figure under the gross label.
 * - **Cancelled payments are not money in.** The Payment Report summed every row, cancelled ones
 *   included, where the Expense Report beside it already left them out.
 */

export const CASH_PAYMENT_MODES = Object.freeze(["CASH"]);
export const UPI_BANK_PAYMENT_MODES = Object.freeze(["UPI", "BANK", "BANK_TRANSFER", "CARD"]);

const amountOf = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

const pickFinite = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
};

/** The payments a sale was settled with: its own split when it has one, else its single mode. */
/**
 * A payment row that no longer stands: cancelled or reversed. On this computer an offline edit
 * keeps the old payment as a `PAYMENT_REVERSAL` posting (local_db.rs
 * replace_local_payment_postings), so a ₹500 cash bill edited to ₹450 showed ₹950 cash (5 Dec 2026).
 */
const VOID_PAYMENT = /CANCEL|VOID|REVERS|FAIL/i;
export const isLivePayment = (payment) => Boolean(payment)
  && !VOID_PAYMENT.test(String(payment.status ?? ""))
  && !VOID_PAYMENT.test(String(payment.posting_type ?? ""));

export const salePaymentParts = (row = {}) => {
  if (Array.isArray(row.payments) && row.payments.length) return row.payments.filter(isLivePayment);
  if (Array.isArray(row.payment_allocations) && row.payment_allocations.length) return row.payment_allocations.filter(isLivePayment);
  return [{ mode: row.payment_mode || "UNKNOWN", amount: amountOf(row.total_amount || row.net_total) }];
};

/** How much of a sale was paid in any of `modes`. */
export const salePaymentAmountIn = (row, modes = []) => {
  const wanted = new Set(modes.map((mode) => String(mode).toUpperCase()));
  return salePaymentParts(row).reduce((sum, payment) => {
    const mode = String(payment?.mode || payment?.payment_mode || "").toUpperCase();
    return wanted.has(mode) ? sum + amountOf(payment?.amount ?? payment?.payment_amount) : sum;
  }, 0);
};

/** A sale's gross (before discounts). `gross_amount` first; zero is a real gross, not "missing". */
export const saleGrossAmount = (row = {}) => pickFinite(row.gross_amount, row.gross_total, row.total_amount) ?? 0;

/** What a bill took off its gross: item discounts and the bill discount together. */
export const saleDiscountAmount = (row = {}) => (
  pickFinite(
    row.discount_amount,
    amountOf(row.item_discount_amount) + amountOf(row.invoice_discount_amount),
  ) ?? 0
);

/** What the bill actually came to, after every discount. Never the gross. */
export const saleNetAmount = (row = {}) => pickFinite(row.total_amount, row.net_total) ?? 0;

/**
 * Cash, UPI/Bank, Gross, Discount and Net for the invoices on screen. When an invoice is shown only
 * in part (an item or search filter narrowed it), its gross is the sum of the items shown, through
 * `itemGross`, so the tile agrees with the rows under it.
 *
 * Gross is BEFORE discount, which is what "Gross" means and what the Gross Total column has always
 * shown. It is reported beside `discount` and `net` because on its own it reads as the shop's sales
 * and is larger than them -- the owner, 18 Dec 2026: "discount ko b sales me entry de rha he".
 * `net` is the bill's own total, the same figure the Dashboard, the P&L and the ledger use.
 *
 * A part-shown invoice has no honest discount or net of its own: the bill discount belongs to the
 * whole bill, not to the items left on screen. Such a period answers `partial: true` and the caller
 * must say so rather than print a number that is quietly short.
 */
export const salesHistoryMoneyTotals = (invoices = [], { itemGross = () => 0 } = {}) => {
  let cash = 0;
  let upiBank = 0;
  let gross = 0;
  let discount = 0;
  let net = 0;
  let partial = false;
  for (const row of Array.isArray(invoices) ? invoices : []) {
    cash += salePaymentAmountIn(row, CASH_PAYMENT_MODES);
    upiBank += salePaymentAmountIn(row, UPI_BANK_PAYMENT_MODES);
    const visible = Array.isArray(row.visible_items) ? row.visible_items : null;
    const all = Array.isArray(row.all_items) ? row.all_items : null;
    const shownInPart = Boolean(visible && all && visible.length < all.length);
    gross += shownInPart
      ? visible.reduce((sum, item) => sum + amountOf(itemGross(item)), 0)
      : saleGrossAmount(row);
    if (shownInPart) {
      partial = true;
      continue;
    }
    discount += saleDiscountAmount(row);
    net += saleNetAmount(row);
  }
  return { cash, upiBank, gross, discount, net, partial };
};

/**
 * Cash from sales less the expenses paid in cash, over the same dates (5 Dec 2026, the owner:
 * "expense ... sale history par total cash me ghatta hi nahi"). Only for the whole period: with a
 * customer, product, payment, user, day, status or search filter on, the sales on screen are a part
 * and taking every expense off them would be wrong, so `narrowed` returns `{ narrowed: true }`.
 * Expenses that could not be read (`expenses` not an array) return `{ unknown: true }`, never 0.
 * Cancelled expenses are left out, as in the Expense Report.
 */
/**
 * The Report Center's expense rows, or undefined when they are not this period's real list: an
 * offline load blanks them to [] (local/reportCenterOffline.js), and a failed server load leaves
 * whatever was there. Undefined makes `salesCashAfterExpenses` say "unknown", never take ₹0 off.
 */
export const reportExpensesOrUnknown = (data = {}) => (
  data?.offlineUnavailable || data?.serverReportsError || !Array.isArray(data?.expenseReport)
    || (Array.isArray(data?.failedSections) && data.failedSections.includes("expenseReport"))
    ? undefined
    : data.expenseReport
);

/**
 * The period's waste at cost from the Report Center's `wasteReport` rows, the same rule P&L uses
 * (waste comes off net profit). Unknown (undefined) offline, after a failed load, or when any row's
 * cost is missing: never a silent 0.
 */
export const reportWasteCostOrUnknown = (data = {}) => {
  if (data?.offlineUnavailable || data?.serverReportsError || !Array.isArray(data?.wasteReport)) return undefined;
  if (Array.isArray(data?.failedSections) && data.failedSections.includes("wasteReport")) return undefined;
  let total = 0;
  for (const row of data.wasteReport) {
    const cost = row?.waste_cost === null || row?.waste_cost === undefined || row?.waste_cost === "" ? NaN : Number(row.waste_cost);
    if (!Number.isFinite(cost)) return undefined;
    total += cost;
  }
  return Number(total.toFixed(2));
};

export const salesCashAfterExpenses = ({ cashFromSales, expenses, narrowed = false } = {}) => {
  if (narrowed) return { narrowed: true };
  if (!Array.isArray(expenses)) return { unknown: true };
  const cashExpenses = expenses
    .filter((row) => String(row?.status || "ACTIVE").toUpperCase() !== "CANCELLED" && row?.active !== false)
    .filter((row) => String(row?.payment_mode || "").trim().toUpperCase() === "CASH")
    .reduce((sum, row) => sum + amountOf(row?.amount), 0);
  const round = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
  return { cashExpenses: round(cashExpenses), cashAfter: round(amountOf(cashFromSales) - cashExpenses) };
};

const isCancelledPayment = (row) => row?.cancelled === true || String(row?.status || "").toUpperCase() === "CANCELLED";

const isSetOffPayment = (row) => String(row?.payment_mode || "").trim().toUpperCase() === "SET_OFF";

/**
 * Payment Report tiles: active payments and rebates, with cancelled ones counted apart. A set-off
 * (mode SET_OFF: one firm's customer and supplier accounts settled against each other) moved no
 * money, so it is counted apart as well, in `setOff`, and never in `payments`.
 */
export const paymentReportTotals = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  const active = list.filter((row) => !isCancelledPayment(row));
  const cancelled = list.filter(isCancelledPayment);
  const moneyRows = active.filter((row) => !isSetOffPayment(row));
  const isSupplierSide = (row) => /SUPPLIER|PURCHASE/i.test(String(row?.payment_type || ""));
  return {
    payments: moneyRows.reduce((sum, row) => sum + amountOf(row.payment_amount), 0),
    // Money in and money out apart (5 Dec 2026): "Payments" added a customer's ₹1,000 and a
    // supplier's ₹800 into ₹1,800, a figure that is neither.
    received: moneyRows.filter((row) => !isSupplierSide(row)).reduce((sum, row) => sum + amountOf(row.payment_amount), 0),
    paid: moneyRows.filter(isSupplierSide).reduce((sum, row) => sum + amountOf(row.payment_amount), 0),
    rebates: active.reduce((sum, row) => sum + amountOf(row.rebate_amount), 0),
    cancelled: cancelled.reduce((sum, row) => sum + amountOf(row.payment_amount), 0),
    setOff: active.filter(isSetOffPayment).reduce((sum, row) => sum + amountOf(row.payment_amount), 0),
    entries: list.length,
  };
};

/**
 * The Day Book's voucher type. A cancellation is tested first: "Customer Sale Cancellation" holds
 * "customer sale", and used to be labelled a POS Sale — the reversal shown as the sale itself.
 */
export const dayBookVoucherLabel = (row = {}) => {
  const original = row.transaction_type || row.voucher_type || "";
  const raw = String(original).toLowerCase();
  if (raw.includes("cancellation") || raw.includes("cancelled")) return String(original).trim();
  if (raw.includes("sale return")) return "Sale Return";
  if (raw.includes("customer sale") || raw === "sale" || raw.includes("pos sale")) return "POS Sale";
  if (raw.includes("supplier purchase") || raw === "purchase") return "Purchase";
  if (raw.includes("supplier payment")) return "Supplier Payment";
  if (raw.includes("customer payment") || raw.includes("customer receipt") || raw === "receipt") return "Customer Receipt";
  if (raw.includes("expense")) return "Expense";
  if (raw.includes("waste")) return "Waste";
  if (raw.includes("opening")) return "Opening Stock";
  if (raw.includes("adjust")) return "Stock Adjustment";
  if (raw.includes("capital")) return "Owner Capital";
  if (raw.includes("drawing")) return "Drawings";
  return original || "-";
};

/**
 * Payment Mode Summary in and out (5 Dec 2026): its "Total Amount" added sales and customer
 * receipts to supplier payments and expenses. Rows carry `source`: Sales, Customer Receipt (in),
 * Supplier Payment, Expense, Purchase Payment (out).
 */
export const paymentModeInOut = (rows = []) => {
  let moneyIn = 0;
  let moneyOut = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const source = String(row?.source || "").toUpperCase();
    if (/SUPPLIER|EXPENSE|PURCHASE/.test(source)) moneyOut += amountOf(row?.total_amount);
    else moneyIn += amountOf(row?.total_amount);
  }
  const round = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
  return { moneyIn: round(moneyIn), moneyOut: round(moneyOut), net: round(moneyIn - moneyOut) };
};

/**
 * Lot-wise sales: which lot of which product sold, and on which days.
 *
 * The owner: "me ye chahta hu ki lot wise entry b dikhe -- konse product ka konsa lot kis kis din
 * bika vo b entries mere pass honi chahiye. aur complicated mt banana."
 *
 * Report Center's View select has offered "Lot-wise" since it was written, and nothing read it: no
 * branch tested for `"LOT"`, so the option fell through and drew the Item-wise table. The data was
 * never the problem. A sale line is split across lots in `sale_batch_allocations`, every write path
 * fills it, and `/sales-history` already returns one item per lot allocation with `lot_name`,
 * `lot_size` and its share of the money. This groups those rows; it fetches nothing and computes no
 * new money.
 *
 * One group per (product, lot), its own sale lines under it in date order, so both of his questions
 * are answered in one table: the group row says how much of that lot went and over how many days,
 * and the lines under it are the entries he asked to keep.
 *
 * Grouped on `canonicalInventoryId`, never `Number()`: on the device a lot id is a string like
 * `offline-lot-7-2`, and `"004"` and `4` are different lots.
 *
 * A line with no lot recorded is kept, in a group of its own labelled by the caller ("No Lot
 * Number"). Every sales-history query joins the allocations with `LEFT JOIN` and falls back to the
 * item's own quantity, so such rows can exist in older bills. Dropping them would have quietly made
 * the lot view sell less than the Item-wise view beside it.
 *
 * Cancelled bills are listed but are no money, exactly as the tiles above the table treat them.
 */
export const lotWiseSalesGroups = (itemRows = [], {
  canonicalId = (value) => String(value ?? "").trim(),
  dayKey = (row) => String(row?.sale_date ?? "").slice(0, 10),
  unitOf = (row) => String(row?.unit ?? "").trim().toUpperCase(),
  isCancelled = (row) => row?.status_label === "Cancelled",
} = {}) => {
  const groups = new Map();
  for (const row of Array.isArray(itemRows) ? itemRows : []) {
    const productId = canonicalId(row?.product_id);
    const lotId = canonicalId(row?.inventory_batch_id);
    const key = `${productId}|${lotId}`;
    const group = groups.get(key) || {
      row_type: "LOT_GROUP",
      display_key: `lot-group-${key}`,
      group_key: key,
      product_id: productId,
      lot_id: lotId,
      item_name: row?.item_name || "Item",
      lot_name: row?.lot_name || "",
      lot_size: row?.lot_size || "",
      days: new Set(),
      invoices: new Set(),
      item_lines: 0,
      gross_total: 0,
      item_discount_total: 0,
      bill_discount_total: 0,
      net_total: 0,
      profit: 0,
      quantity_groups: new Map(),
      rows: [],
    };
    group.item_lines += 1;
    const day = dayKey(row);
    if (day) group.days.add(day);
    if (row?.sale_id !== undefined && row?.sale_id !== null) group.invoices.add(canonicalId(row.sale_id));
    if (!isCancelled(row)) {
      group.gross_total += amountOf(row?.gross_total);
      group.item_discount_total += amountOf(row?.item_discount_total);
      group.bill_discount_total += amountOf(row?.bill_discount_total);
      group.net_total += amountOf(row?.net_total);
      group.profit += amountOf(row?.profit);
      const unit = unitOf(row);
      group.quantity_groups.set(unit, (group.quantity_groups.get(unit) || 0) + amountOf(row?.quantity));
    }
    group.rows.push({ ...row, row_type: "LOT_ITEM", display_key: `lot-item-${key}-${row?.display_key ?? group.rows.length}` });
    groups.set(key, group);
  }
  const sorted = [...groups.values()].sort((left, right) => {
    const byProduct = String(left.item_name).localeCompare(String(right.item_name));
    if (byProduct !== 0) return byProduct;
    return String(left.lot_name).localeCompare(String(right.lot_name));
  });
  return sorted.flatMap((group) => [
    {
      ...group,
      day_count: group.days.size,
      invoice_count: group.invoices.size,
    },
    // Oldest first inside a lot: a lot is bought once and sold down, so reading it in the order it
    // went is how he checks it off.
    ...[...group.rows].sort((left, right) => String(dayKey(left)).localeCompare(String(dayKey(right)))),
  ]);
};
