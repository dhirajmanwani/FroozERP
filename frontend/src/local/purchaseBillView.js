/**
 * Words and figures for a purchase bill, read back as a bill: the Bills screen's "View bill" and the
 * summary beside Purchase Entry's charges and payment.
 *
 * Both used to be a grid of twelve tiles in which "Other charges" and "Crate and other charges"
 * sat side by side and every zero was drawn. Here a bill reads top to bottom: items, the charges
 * that were actually added, gross, rebate, net, and what was paid with it.
 *
 * Rules kept:
 *   * A figure that cannot be read is `null` (drawn as a dash), never 0 (CLAUDE.md).
 *   * A charge of 0 is left out of the list; the gross still includes everything.
 *   * `paid_amount` on a bill is only what was paid with the bill ("Paid now"). Payments made later
 *     in Pay Supplier are not on the bill row (they would be counted twice), so the bill never
 *     claims a balance it cannot know; it says where later payments are.
 */
import { formatQuantityWithUnit } from "./stockScreens.js";
import { rebateFormulaLabel } from "./rebateFormula.js";

const money2 = (value) => Math.round(value * 100) / 100;

const readMoney = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? money2(number) : null;
};

const text = (value) => String(value ?? "").trim();

const dayKey = (value) => {
  const raw = text(value);
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : "";
};

const percentWords = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return `${Number(number.toFixed(3))}%`;
};

/**
 * "Rebate (× 105 / 107)" when a slab's formula decided it, "Rebate (1.869%)" from the percent, and
 * plain "Rebate" when there is neither (or the percent is 0).
 */
const rebateLabel = (formula, percent) => {
  const words = rebateFormulaLabel(formula);
  if (words) return `Rebate (${words})`;
  const number = Number(percent);
  return Number.isFinite(number) && number > 0 ? `Rebate (${percentWords(number)})` : "Rebate";
};

const chargeLineLabel = (line) => {
  const name = text(line?.charge_name) || "Charge";
  const quantity = Number(line?.quantity);
  return Number.isFinite(quantity) && quantity > 0 && quantity !== 1 ? `${name} × ${Number(quantity.toFixed(3))}` : name;
};

/**
 * The charge lines a summary shows, in bill order, zeros left out. `lines` are the priced crate and
 * listed charges (`buildChargesForBill(...).lines`, or a saved bill's `purchase_charges`).
 */
/**
 * Paid, Partial or Pending for the bill being entered, compared in whole paise.
 *
 * The screen adds up unrounded line figures (a 2% mandi tax on ₹10,490.20 is ₹209.804), so the net
 * could be ₹10,500.004 while ₹10,500.00 was paid in full, and the bill read "Partial" although the
 * server saves it as PAID (found 2 Dec 2026). Both sides are rounded to the paisa first, as the
 * server does.
 */
export const purchaseEntryPaymentStatus = (netPayable, paidAmount) => {
  const net = Math.round(Number(netPayable || 0) * 100);
  const paid = Math.round(Number(paidAmount || 0) * 100);
  if (net > 0 && paid >= net) return "Paid";
  return paid > 0 ? "Partial" : "Pending";
};

export const purchaseChargeLines = ({ mandiTaxAmount, mandiTaxLabel = "Mandi tax", freight, labour, typedOther, lines = [] } = {}) => {
  const rows = [
    { key: "mandi", label: mandiTaxLabel, amount: readMoney(mandiTaxAmount) },
    { key: "freight", label: "Freight", amount: readMoney(freight) },
    { key: "labour", label: "Labour", amount: readMoney(labour) },
    { key: "other", label: "Other charges", amount: readMoney(typedOther) },
    ...(Array.isArray(lines) ? lines : []).map((line, index) => ({
      key: `line-${line?.id ?? line?.selection_index ?? index}`,
      label: chargeLineLabel(line),
      amount: readMoney(line?.amount),
    })),
  ];
  // An unreadable figure stays (drawn as a dash); only a real zero is dropped.
  return rows.filter((row) => row.amount === null || row.amount !== 0);
};

/**
 * The summary beside Purchase Entry's charges and payment, from the screen's own summary object
 * (`purchaseSummary` / `purchaseCartSummary` in App.jsx).
 */
export const purchaseEntrySummary = (summary = {}, { chargeLines = [], purchaseType = "CREDIT", mandiTaxExempt = false } = {}) => {
  const pending = summary?.paymentStatus === "Bill Pending";
  const mixedTax = summary?.mandiTaxPercent === "Mixed";
  const mandiTaxLabel = mixedTax ? "Mandi tax (by origin)" : `Mandi tax (${percentWords(summary?.mandiTaxPercent) || "0%"})`;
  // "Mandi tax 0%" reads like a rate that was applied and happened to come out at nothing, which is
  // a different statement from "this kind of purchase carries no mandi tax" (27 Dec 2026).
  const badge = mandiTaxExempt === true
    ? "No mandi tax"
    : mixedTax ? "Mandi tax by origin" : `Mandi tax ${percentWords(summary?.mandiTaxPercent) || "0%"}`;
  if (pending) {
    return {
      pending: true,
      itemsAmount: readMoney(summary?.basicAmount),
      charges: [],
      gross: null,
      rebate: null,
      net: null,
      paid: null,
      balance: null,
      status: "Bill pending",
      mandiTaxBadge: "",
    };
  }
  const typedOther = Number.isFinite(Number(summary?.typedOtherCharges)) ? summary.typedOtherCharges : summary?.otherCharges;
  const status = summary?.rebateDecision?.status;
  const rebate = status === "CREDIT"
    ? { label: "Rebate", amount: null, note: "Worked out when paid" }
    : status === "BAD_DATE" || status === "BAD_FORMULA"
      ? { label: "Rebate", amount: null, note: status === "BAD_FORMULA" ? "Fix the slab's formula in Settings" : "" }
      : {
        label: rebateLabel(summary?.rebateDecision?.formula, summary?.rebatePercent),
        amount: readMoney(summary?.rebateAmount),
        note: "",
      };
  const paidNow = purchaseType === "CASH";
  // Paid above the bill is clamped to a zero balance everywhere else, because a bill cannot owe a
  // negative amount. On the screen that zero would read as "settled, nothing left" beside an
  // "Amount paid" the bill will refuse -- an error rendering as zero, which this app does not do
  // (CLAUDE.md). The summary names the excess instead (27 Dec 2026).
  const paidFigure = readMoney(summary?.paidAmount);
  const netFigure = readMoney(summary?.netPayable);
  const overpaidBy = paidNow && paidFigure !== null && netFigure !== null && paidFigure - netFigure > 0.005
    ? paidFigure - netFigure
    : null;
  return {
    pending: false,
    itemsAmount: readMoney(summary?.basicAmount),
    charges: purchaseChargeLines({
      mandiTaxAmount: summary?.mandiTaxAmount,
      mandiTaxLabel,
      freight: summary?.freightCharges,
      labour: summary?.labourCharges,
      typedOther,
      lines: chargeLines,
    }),
    gross: readMoney(summary?.grossAmount),
    rebate,
    net: readMoney(summary?.netPayable),
    paid: paidNow ? paidFigure : null,
    balance: paidNow ? readMoney(summary?.balanceAmount) : null,
    overpaidBy,
    balanceLabel: overpaidBy === null ? "Balance" : "Paid over the bill",
    status: overpaidBy === null ? (summary?.paymentStatus || "") : "Paid over the bill",
    mandiTaxBadge: badge,
  };
};

const MODE_WORDS = Object.freeze({ CASH: "Cash", UPI: "UPI", CARD: "Card", BANK_TRANSFER: "Bank transfer", CHEQUE: "Cheque" });
const modeWords = (mode) => {
  const key = text(mode).toUpperCase();
  return MODE_WORDS[key] || text(mode);
};

const statusWords = (bill) => {
  if (text(bill?.purchase_status).toUpperCase() === "CANCELLED") return { label: "Cancelled", tone: "negative" };
  if (text(bill?.purchase_bill_status).toUpperCase() === "BILL_PENDING") return { label: "Bill pending", tone: "attention" };
  return { label: "Bill complete", tone: "positive" };
};

/**
 * A saved purchase bill as a bill. `bill` is one entry of `groupPurchaseBills` (the bill's own
 * columns, plus `items`, one per fruit).
 */
export const purchaseBillView = (bill = {}) => {
  const items = (Array.isArray(bill?.items) && bill.items.length ? bill.items : [bill]).map((item, index) => {
    const quantity = Number(item?.quantity);
    const rate = readMoney(item?.purchase_rate);
    const knownQuantity = Number.isFinite(quantity);
    return {
      key: String(item?.purchase_item_id ?? index),
      name: text(item?.product_name) || "Item",
      lot: [text(item?.lot_name || item?.item_lot_name), text(item?.lot_size || item?.item_lot_size)].filter(Boolean).join(" / "),
      quantity: knownQuantity ? formatQuantityWithUnit(quantity, item?.unit) : null,
      rate,
      amount: knownQuantity && rate !== null ? money2(quantity * rate) : null,
    };
  });
  const chargeLines = Array.isArray(bill?.purchase_charges) ? bill.purchase_charges : [];
  const chargeLinesTotal = chargeLines.reduce((sum, line) => sum + (Number(line?.amount) || 0), 0);
  const otherCharges = readMoney(bill?.other_charges);
  // `other_charges` holds the typed amount plus the crate and listed charge lines.
  const typedOther = otherCharges === null ? null : money2(otherCharges - chargeLinesTotal);
  const mandiPercent = percentWords(bill?.mandi_tax_percent);
  const rebatePercent = Number(bill?.rebate_percent);
  const paidNow = readMoney(bill?.paid_amount);
  const cash = text(bill?.purchase_type).toUpperCase() === "CASH";
  return {
    billNo: text(bill?.id),
    supplier: text(bill?.supplier_name) || "Unknown supplier",
    supplierBillNo: text(bill?.bill_number),
    purchaseDate: dayKey(bill?.purchase_date),
    billDate: dayKey(bill?.bill_date),
    enteredBy: text(bill?.created_by_name),
    status: statusWords(bill),
    // A pending arrival is a real bill to look at -- the goods are in the shop -- it just has no
    // rates yet, so most of its money reads as a dash. Said in words on the sheet, because a page
    // of dashes otherwise looks like something that failed rather than something not yet entered.
    // CLAUDE.md: a missing figure must have a state of its own, never a zero.
    pending: text(bill?.purchase_bill_status).toUpperCase() === "BILL_PENDING",
    pendingNote: text(bill?.purchase_bill_status).toUpperCase() === "BILL_PENDING"
      ? "Rates have not been entered for this arrival yet, so the amounts below are blank rather than zero. Enter them in Bill received."
      : "",
    items,
    itemsAmount: readMoney(bill?.basic_amount),
    charges: purchaseChargeLines({
      mandiTaxAmount: bill?.mandi_tax_amount,
      mandiTaxLabel: mandiPercent && Number(bill?.mandi_tax_percent) > 0 ? `Mandi tax (${mandiPercent})` : "Mandi tax",
      freight: bill?.freight_charges,
      labour: bill?.labour_charges,
      typedOther,
      lines: chargeLines,
    }),
    gross: readMoney(bill?.gross_amount),
    rebate: {
      label: rebateLabel(bill?.rebate_formula, rebatePercent),
      amount: readMoney(bill?.rebate_amount),
    },
    net: readMoney(bill?.net_payable),
    payment: cash
      ? {
        label: "Paid with the bill",
        amount: paidNow,
        mode: modeWords(bill?.payment_mode),
        date: dayKey(bill?.payment_date),
        reference: text(bill?.payment_reference_number),
      }
      : { label: "Credit", amount: null, mode: "", date: "", reference: "" },
    laterPaymentsNote: "Payments made later in Pay Supplier are in Accounts, in the supplier's ledger.",
    notes: text(bill?.remarks),
  };
};
