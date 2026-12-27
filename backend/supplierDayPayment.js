"use strict";

/**
 * Pay a supplier's bills together with one payment (3 Dec 2026). The owner: all purchases from one
 * supplier on one day should be paid with one payment; he had to pay two same-day bills from
 * Neeraj separately.
 *
 * One payment typed once becomes one `supplier_payments` row per bill, all sharing a
 * `payment_group_id`, so every reader that already understands "a payment against a bill" (the
 * open-bill list, the bill's payment lock, the supplier's ledger and balance) keeps working with no
 * new rule to learn. Each bill is cleared exactly as if it had been paid on its own in full on the
 * payment date: `purchaseRebate.settleBillRebate` decides its amount to settle and its rebate.
 *
 * A group is all or nothing: the amount typed must be what the bills need to clear (within one
 * paisa), because sharing a part payment over several bills would pick which bill stays open, and
 * only a clearing payment earns a rebate. A part payment is made one bill at a time.
 *
 * With a typed rebate (`manualRebate`), the automatic rule is not used: the typed total is shared
 * over the bills in proportion to what is open on each (the remainder on the last), and each bill
 * is paid what is open on it less its share. "Open" rather than the automatic amount to settle:
 * the latter already has the automatic rebate taken off, which the typed rebate replaces.
 *
 * "No mandi tax no rebate" (the owner, 27 Dec 2026): a bill the mandi tax tick exempts earns nothing
 * from the payment that clears it, and a typed total rebate refuses the whole day payment rather
 * than being shared onto such a bill.
 *
 * Pure: the route locks the bills and reads their figures; this decides the money.
 */

const purchaseRebate = require("./purchaseRebate");

const { formatRupees } = purchaseRebate;
const round2Money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** Within one paisa of what the bills need counts as what they need. */
const DAY_PAYMENT_TOLERANCE = 0.01;

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const billLabel = (bill) => `Bill #${text(bill?.id)}${text(bill?.bill_number) ? ` (${text(bill.bill_number)})` : ""}`;

/**
 * The bill ids a request names, or an error. `purchase_ids` must be an array of distinct positive
 * whole numbers; one id is a single-bill payment (the caller pays it as before).
 *
 * @returns {{ids: number[]} | {error: {code: string, message: string}}}
 */
const readPurchaseIds = (value) => {
  const refuse = { error: { code: "DAY_PAYMENT_BILLS_INVALID", message: "Choose the bills to pay again." } };
  if (!Array.isArray(value) || value.length === 0) return refuse;
  const ids = [];
  for (const raw of value) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0 || ids.includes(parsed)) return refuse;
    ids.push(parsed);
  }
  return { ids: ids.sort((left, right) => left - right) };
};

/** One bill's figures as `settleBillRebate` reads them. */
const settlementBill = (bill) => ({
  purchaseDate: bill.purchase_date,
  grossAmount: bill.gross_amount,
  rebateAmount: bill.rebate_amount,
  paidAmount: bill.paid_amount,
  linkedPaid: bill.linked_paid,
  linkedRebate: bill.linked_rebate,
  generalPaid: bill.general_paid,
  // "No mandi tax no rebate" (the owner, 27 Dec 2026): the tick the bill was saved with, so a bill
  // billed without mandi tax earns nothing from the payment that clears it.
  mandiTaxExempt: bill.mandi_tax_exempt === true,
});

/**
 * What each bill needs to clear on `paymentDate`, and its rebate.
 *
 * @param {object} input
 * @param {object[]} input.rules  the active rebate rules
 * @param {object[]} input.bills  rows with `id`, `bill_number`, `purchase_date` (YYYY-MM-DD),
 *   `gross_amount`, `rebate_amount`, `paid_amount`, `linked_paid`, `linked_rebate`, `general_paid`
 * @param {string} input.paymentDate YYYY-MM-DD
 * @param {number|null} [input.manualRebate] a typed total rebate, or null for the automatic one
 * @returns {{refusal: {status: number, code: string, message: string}} |
 *   {lines: object[], amountToSettle: number, rebateTotal: number, openTotal: number}}
 *   Each line: `{ bill, openAmount, amountToSettle, rebateAmount, days, percent, ruleName, formula, manual }`.
 */
const planDayBills = ({ rules, bills = [], paymentDate, manualRebate = null } = {}) => {
  const list = Array.isArray(bills) ? bills : [];
  if (list.length === 0) {
    return { refusal: { status: 409, code: "NO_OPEN_DAY_BILLS", message: "This supplier has no open bills to pay for that day." } };
  }
  const manual = manualRebate !== null && manualRebate !== undefined;
  const lines = [];
  if (!manual) {
    for (const bill of list) {
      // Paying the bill in full: the amount is left out so only the decision comes back, and the
      // one refusal that says so ("Enter the amount paid") is expected and not a refusal here.
      // A bill whose rebate was typed keeps it: no automatic rebate is added on top (3 Dec 2026).
      const billRules = bill.rebate_manual === true ? [] : rules;
      const decision = purchaseRebate.settleBillRebate({ rules: billRules, bill: settlementBill(bill), paymentDate, paymentAmount: Number.NaN });
      if (decision.refusal && decision.refusal.code !== "INVALID_PAYMENT_AMOUNT") {
        return {
          refusal: {
            status: decision.refusal.code === "BILL_ALREADY_SETTLED" ? 409 : 400,
            code: decision.refusal.code,
            message: `${billLabel(bill)}: ${decision.refusal.message}`,
            purchase_id: bill.id,
          },
        };
      }
      lines.push({
        bill,
        openAmount: decision.open,
        amountToSettle: decision.amountToSettle,
        rebateAmount: decision.potential,
        days: decision.days,
        percent: decision.rule ? decision.percent : 0,
        ruleName: decision.rule ? text(decision.rule.rule_name).slice(0, 120) || null : null,
        formula: decision.rule ? decision.formula || null : null,
        manual: false,
      });
    }
  } else {
    const typed = round2Money(number(manualRebate));
    // "No mandi tax no rebate" (27 Dec 2026). A typed total is shared over the bills by what is open
    // on each, and a bill with no mandi tax may take no share of it. The whole day payment is
    // refused, naming the bill: sharing the rebate over the rest instead would quietly give the
    // other bills more than the owner typed against them, and leaving the exempt bill a share of
    // zero would make a rebate he typed disappear without a word.
    const exempt = list.find((bill) => bill.mandi_tax_exempt === true);
    if (typed > 0 && exempt) {
      return {
        refusal: {
          status: 400,
          code: "MANDI_TAX_EXEMPT_NO_REBATE",
          message: `${billLabel(exempt)}: ${purchaseRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE}`,
          purchase_id: exempt.id,
        },
      };
    }
    // Each bill's open amount, measured with a rebate of 0 (which an exempt bill accepts).
    const opens = list.map((bill) => purchaseRebate.settleBillManualRebate({
      bill: settlementBill(bill), paymentDate, paymentAmount: 0, manualRebate: 0,
    }));
    for (let index = 0; index < list.length; index += 1) {
      const refusal = opens[index].refusal;
      if (refusal) {
        return {
          refusal: {
            status: refusal.code === "BILL_ALREADY_SETTLED" ? 409 : 400,
            code: refusal.code,
            message: `${billLabel(list[index])}: ${refusal.message}`,
            purchase_id: list[index].id,
          },
        };
      }
    }
    const openTotal = round2Money(opens.reduce((sum, decision) => sum + decision.open, 0));
    if (typed > openTotal + purchaseRebate.MONEY_TOLERANCE) {
      return {
        refusal: {
          status: 400,
          code: "MANUAL_REBATE_TOO_HIGH",
          message: `The rebate of ${formatRupees(typed)} is more than these ${list.length} bills have open (${formatRupees(openTotal)}). Enter a smaller rebate, or leave the box empty for the automatic rebate.`,
        },
      };
    }
    const shares = purchaseRebate.splitByAmounts(typed, opens.map((decision) => decision.open));
    list.forEach((bill, index) => {
      const open = opens[index].open;
      const gross = round2Money(number(bill.gross_amount));
      lines.push({
        bill,
        openAmount: open,
        amountToSettle: round2Money(open - shares[index]),
        rebateAmount: shares[index],
        days: opens[index].days,
        percent: gross > 0 ? Math.round((shares[index] * 100 / gross + Number.EPSILON) * 1000) / 1000 : 0,
        ruleName: purchaseRebate.MANUAL_REBATE_RULE_NAME,
        formula: null,
        manual: true,
      });
    });
  }
  return {
    lines,
    amountToSettle: round2Money(lines.reduce((sum, line) => sum + line.amountToSettle, 0)),
    rebateTotal: round2Money(lines.reduce((sum, line) => sum + line.rebateAmount, 0)),
    openTotal: round2Money(lines.reduce((sum, line) => sum + line.openAmount, 0)),
  };
};

/** A plan line as the API shows it. */
const dayBillRow = (line) => ({
  id: line.bill.id,
  bill_number: line.bill.bill_number || null,
  purchase_date: line.bill.purchase_date,
  gross_amount: round2Money(number(line.bill.gross_amount)),
  open_amount: line.openAmount,
  amount_to_settle: line.amountToSettle,
  rebate_amount: line.rebateAmount,
  rebate_days: Number.isFinite(line.days) ? line.days : null,
  rebate_percent: line.percent,
  rebate_rule_name: line.ruleName,
  rebate_formula: line.formula,
  rebate_manual: line.manual,
});

/**
 * Null when `paymentAmount` clears every bill of `plan` (within one paisa), else the refusal.
 * A part payment of a group is refused with what to enter instead.
 */
const dayPaymentAmountRefusal = (plan, paymentAmount) => {
  const amount = Number(paymentAmount);
  if (Number.isFinite(amount) && Math.abs(round2Money(amount) - plan.amountToSettle) <= DAY_PAYMENT_TOLERANCE + 1e-9) return null;
  const count = plan.lines.length;
  const need = formatRupees(plan.amountToSettle);
  const after = plan.rebateTotal > 0 ? ` (after ${formatRupees(plan.rebateTotal)} rebate)` : "";
  return {
    status: 400,
    code: "DAY_PAYMENT_AMOUNT_MISMATCH",
    message: `These ${count} bills need ${need} to clear${after}. Enter ${need}, or pay one bill at a time. Paying part of several bills together is not supported.`,
    amount_to_settle: plan.amountToSettle,
    rebate_amount: plan.rebateTotal,
    open_amount: plan.openTotal,
    bills: plan.lines.map(dayBillRow),
  };
};

module.exports = {
  DAY_PAYMENT_TOLERANCE,
  readPurchaseIds,
  planDayBills,
  dayBillRow,
  dayPaymentAmountRefusal,
};
