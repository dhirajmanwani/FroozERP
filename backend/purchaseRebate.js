"use strict";

/**
 * Supplier rebate on a purchase bill: the rules, kept out of `server.js` so `node:test` can drive
 * them (see `purchaseRebate.test.js`). The same rules live in `frontend/src/local/purchaseRebate.js`,
 * which Purchase Entry and Accounts -> Pay supplier use to preview the rebate; the two must agree to
 * the paisa, or the screen shows one rebate and the books record another.
 *
 * The owner's rule (30 Nov 2026). The rebate is picked automatically by how fast the supplier was
 * paid, never chosen from a dropdown:
 *
 *   - days = payment date - arrival date (`purchases.purchase_date`), whole days on YYYY-MM-DD.
 *     A payment dated before the arrival counts as 0 days.
 *   - Among ACTIVE rebate rules, the one with the smallest `pay_within_days` that is >= days.
 *     None left (paid too late) means 0%.
 *   - The base is the whole bill's gross: fruit + mandi tax + freight + labour + other charges +
 *     crate charges, as before.
 *
 * Two places decide it:
 *
 *   - "Paid now" on the bill itself (`decidePaidNowRebate`). The rebate is earned only when what was
 *     paid covers the bill after the rebate; a short payment earns nothing now (it can still be
 *     earned later by the payment that clears the bill). A credit bill ("pay later") earns nothing
 *     at completion.
 *   - A supplier payment recorded against one bill (`settleBillRebate`). Only the payment that
 *     clears the bill earns the rebate, and it is worked out on the whole bill's gross, less any
 *     rebate the bill already took. It is recorded on the payment (`supplier_payments.rebate_amount`),
 *     which every reader already counts as a supplier credit; no lot's cost is rewritten.
 *
 * Numbers that can legitimately be 0 (`pay_within_days` 0 is the "Same Day" rule) are picked with
 * explicit `Number.isFinite` checks, never `??` or `||`. Money rounds to 2 dp, half away from zero,
 * and the unit cost to 4 dp, exactly like `roundCurrency` / `roundUnitCost` in server.js.
 */

/** Payments within half a paisa of the target count as the target. */
const MONEY_TOLERANCE = 0.005;
const DAY_MS = 24 * 60 * 60 * 1000;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const round4 = (value) => Math.round((Number(value) + Number.EPSILON) * 10000) / 10000;

/** A finite number from `value`, or `fallback` (which may itself be NaN) when there is none. */
const finiteOr = (value, fallback) => {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** `record[snake]`, or `record[camel]` when the first is missing. 0 is a value, not a miss. */
const field = (record, snake, camel) => {
  if (!record || typeof record !== "object") return undefined;
  const first = record[snake];
  return first === undefined || first === null ? record[camel] : first;
};

/** Milliseconds at UTC midnight of a `YYYY-MM-DD` key, or NaN for anything that is not a real date. */
const dateKeyToUtc = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value === null || value === undefined ? "" : value).trim());
  if (!match) return Number.NaN;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  // 2026-02-30 is not a date; Date.UTC would quietly roll it into March.
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return Number.NaN;
  }
  return time;
};

/**
 * Whole days from `fromDateKey` (the arrival) to `toDateKey` (the payment), both `YYYY-MM-DD`.
 * NaN when either is not a real date. A payment dated before the arrival is 0 days.
 */
const rebateDays = (fromDateKey, toDateKey) => {
  const from = dateKeyToUtc(fromDateKey);
  const to = dateKeyToUtc(toDateKey);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return Number.NaN;
  return Math.max(0, Math.round((to - from) / DAY_MS));
};

const isActiveRule = (rule) => {
  if (!rule || typeof rule !== "object") return false;
  const active = rule.active;
  return !(active === false || active === "false" || active === "f" || active === 0);
};

/**
 * The rule a payment `days` after arrival earns: among active rules, the smallest
 * `pay_within_days` that is >= days; two rules with the same window go to the higher percent. A
 * rule whose `pay_within_days` or `rebate_percent` is missing or blank is skipped, never read as 0.
 * `{ rule: null, percent: 0 }` when none applies, or when `days` is not a number (a bad date must
 * never pick a rule).
 */
const pickRebateRule = (rules, days) => {
  const none = { rule: null, percent: 0 };
  if (!Number.isFinite(days) || days < 0) return none;
  let best = null;
  let bestWithin = Number.POSITIVE_INFINITY;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!isActiveRule(rule)) continue;
    const within = finiteOr(field(rule, "pay_within_days", "payWithinDays"), Number.NaN);
    if (!Number.isFinite(within) || within < days) continue;
    const percent = finiteOr(field(rule, "rebate_percent", "rebatePercent"), Number.NaN);
    if (!Number.isFinite(percent) || percent < 0) continue;
    // Two rules with the same window: the higher percent wins (then the first listed), so the
    // answer does not depend on the order the rules came in.
    const bestPercent = best ? finiteOr(field(best, "rebate_percent", "rebatePercent"), 0) : Number.NEGATIVE_INFINITY;
    if (within < bestWithin || (within === bestWithin && percent > bestPercent)) {
      best = rule;
      bestWithin = within;
    }
  }
  if (!best) return none;
  return { rule: best, percent: finiteOr(field(best, "rebate_percent", "rebatePercent"), 0) };
};

/**
 * The rebate on a bill completed (or created, or edited) with "Paid now" or "Credit (pay later)".
 *
 * @param {object} input
 * @param {object[]} input.rules       the rebate rules (inactive ones are ignored)
 * @param {string} input.purchaseType  "CASH" (paid now) or "CREDIT" (pay later)
 * @param {string} input.arrivalDate   `purchases.purchase_date`, YYYY-MM-DD
 * @param {string} [input.paymentDate] YYYY-MM-DD; missing means the arrival date
 * @param {number} input.grossAmount   the whole bill's gross
 * @param {number} input.paidAmount    paid now
 * @returns {{days: number, rule: object|null, percent: number, rebateAmount: number,
 *            netPayable: number, applies: boolean, reason: string|null}}
 *   `reason` is null when the rebate applies, else one of "CREDIT", "INVALID_DATE", "NO_RULE",
 *   "NOT_PAID_IN_FULL". When it does not apply, `rule` is null and `percent` 0.
 */
const decidePaidNowRebate = ({ rules, purchaseType, arrivalDate, paymentDate, grossAmount, paidAmount } = {}) => {
  const gross = round2(finiteOr(grossAmount, 0));
  const paid = finiteOr(paidAmount, 0);
  const noRebate = (reason, days) => ({
    days,
    rule: null,
    percent: 0,
    rebateAmount: 0,
    netPayable: gross,
    applies: false,
    reason,
  });
  const type = String(purchaseType || "").trim().toUpperCase();
  const hasPaymentDate = paymentDate !== null && paymentDate !== undefined && String(paymentDate).trim() !== "";
  const days = rebateDays(arrivalDate, hasPaymentDate ? paymentDate : arrivalDate);
  if (type !== "CASH") return noRebate("CREDIT", Number.isFinite(days) ? days : Number.NaN);
  if (!Number.isFinite(days)) return noRebate("INVALID_DATE", Number.NaN);
  const { rule, percent } = pickRebateRule(rules, days);
  if (!rule) return noRebate("NO_RULE", days);
  const rebateAmount = round2(gross * percent / 100);
  const netPayable = round2(gross - rebateAmount);
  if (paid + MONEY_TOLERANCE < netPayable) return noRebate("NOT_PAID_IN_FULL", days);
  return { days, rule, percent, rebateAmount, netPayable, applies: true, reason: null };
};

/**
 * What a supplier payment recorded against one completed bill does to that bill.
 *
 *   open           = gross - bill rebate - paid on the bill - every active linked payment
 *                    (its payment and its rebate)
 *   potential      = min(open, max(0, round2(gross x rule% / 100) - bill rebate - linked rebates)),
 *                    the rule picked by the days from arrival to this payment's date
 *   amountToSettle = open - potential
 *
 * A payment of at least `amountToSettle` (within half a paisa) clears the bill and earns
 * `potential`; anything less earns nothing. More than `amountToSettle` is refused, and so is any
 * payment against a bill that is already settled.
 *
 * @param {object} input
 * @param {object[]} input.rules
 * @param {object} input.bill  `{ purchaseDate, grossAmount, rebateAmount, paidAmount, linkedPaid, linkedRebate }`
 * @param {string} input.paymentDate YYYY-MM-DD
 * @param {number} input.paymentAmount
 * @returns {{open: number, days: number, rule: object|null, percent: number, potential: number,
 *            amountToSettle: number, settles: boolean, rebateAmount: number,
 *            refusal: null | {code: string, message: string}}}
 */
const settleBillRebate = ({ rules, bill = {}, paymentDate, paymentAmount } = {}) => {
  const gross = round2(finiteOr(field(bill, "grossAmount", "gross_amount"), 0));
  const billRebate = round2(finiteOr(field(bill, "rebateAmount", "rebate_amount"), 0));
  const billPaid = round2(finiteOr(field(bill, "paidAmount", "paid_amount"), 0));
  const linkedPaid = round2(finiteOr(field(bill, "linkedPaid", "linked_paid"), 0));
  const linkedRebate = round2(finiteOr(field(bill, "linkedRebate", "linked_rebate"), 0));
  const generalPaid = round2(finiteOr(field(bill, "generalPaid", "general_paid"), 0));
  const payment = finiteOr(paymentAmount, Number.NaN);
  const open = round2(gross - billRebate - billPaid - linkedPaid - linkedRebate - generalPaid);
  const days = rebateDays(field(bill, "purchaseDate", "purchase_date"), paymentDate);

  const base = {
    open,
    days,
    rule: null,
    percent: 0,
    potential: 0,
    amountToSettle: open,
    settles: false,
    rebateAmount: 0,
    refusal: null,
  };
  if (!Number.isFinite(days)) {
    return { ...base, refusal: { code: "INVALID_PAYMENT_DATE", message: "Enter the payment date." } };
  }
  const { rule, percent } = pickRebateRule(rules, days);
  // Never more than is open: a rebate cannot take a bill below zero (a back-dated clearing payment
  // can pick a richer rule than the part payments before it).
  const potential = rule
    ? Math.min(Math.max(0, open), Math.max(0, round2(round2(gross * percent / 100) - billRebate - linkedRebate)))
    : 0;
  const amountToSettle = round2(open - potential);
  const decided = { ...base, rule, percent: rule ? percent : 0, potential, amountToSettle };

  if (open <= MONEY_TOLERANCE) {
    return {
      ...decided,
      refusal: {
        code: "BILL_ALREADY_SETTLED",
        message: "This bill is already settled. Record the payment without choosing a bill, or choose another bill.",
      },
    };
  }
  if (!Number.isFinite(payment) || payment <= 0) {
    return { ...decided, refusal: { code: "INVALID_PAYMENT_AMOUNT", message: "Enter the amount paid." } };
  }
  if (payment > amountToSettle + MONEY_TOLERANCE) {
    const rebateText = potential > 0 ? ` after the ${formatRupees(potential)} rebate` : "";
    return {
      ...decided,
      refusal: {
        code: "PAYMENT_EXCEEDS_BILL",
        message: `This bill needs only ${formatRupees(amountToSettle)} to clear${rebateText}. `
          + "Pay that much against the bill, and record the rest without choosing a bill.",
      },
    };
  }
  const settles = payment + MONEY_TOLERANCE >= amountToSettle;
  return { ...decided, settles, rebateAmount: settles ? potential : 0 };
};

/**
 * Share a bill-level rebate of `percent` across the bill's lines.
 *
 * The rebate is worked out once on the whole bill's gross (as the paid-now decision is), then shared
 * by each line's gross with the last line taking the remainder, so the lines always add up to the
 * bill to the paisa. Each line's net is its gross less its share, and its landed unit cost is
 * net / quantity, rounded to 4 dp as `buildPurchaseFinancials` always did. For one line this is
 * exactly `round2(gross x % / 100)`.
 *
 * @param {{grossAmount: number, quantity: number}[]} lines
 * @param {number} percent
 * @returns {{rebateAmount: number, netPayable: number, effectiveCostPerUnit: number}[]}
 */
const applyRebateToLines = (lines, percent) => {
  const list = Array.isArray(lines) ? lines : [];
  const rate = finiteOr(percent, 0);
  const grosses = list.map((line) => round2(finiteOr(field(line, "grossAmount", "gross_amount"), 0)));
  const grossTotal = round2(grosses.reduce((sum, gross) => sum + gross, 0));
  const billRebate = rate > 0 ? round2(grossTotal * rate / 100) : 0;
  let used = 0;
  return list.map((line, index) => {
    const gross = grosses[index];
    const isLast = index === list.length - 1;
    const share = billRebate === 0
      ? 0
      : isLast
        ? round2(billRebate - used)
        : grossTotal > 0 ? round2(billRebate * gross / grossTotal) : 0;
    used = round2(used + share);
    const netPayable = round2(gross - share);
    const quantity = finiteOr(field(line, "quantity", "quantity"), 0);
    return {
      rebateAmount: share,
      netPayable,
      effectiveCostPerUnit: quantity > 0 ? round4(netPayable / quantity) : 0,
    };
  });
};

/** ₹1,234.50 in the Indian grouping, for refusal messages. */
const formatRupees = (value) => {
  const amount = round2(finiteOr(value, 0));
  const negative = amount < 0;
  const [whole, fraction] = Math.abs(amount).toFixed(2).split(".");
  const lastThree = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${lastThree}` : lastThree;
  return `${negative ? "-" : ""}₹${grouped}.${fraction}`;
};

/**
 * Share a supplier's general payments (made without choosing a bill) over the open bills, oldest
 * first, so a bill already paid that way does not read as open.
 *
 * General payments were never tied to a bill, so the only honest measure of them is the supplier's
 * outstanding balance: whatever the open bills add up to beyond it has been paid already. That
 * excess is taken off the oldest bills first, the order a supplier is normally paid in, and kept on
 * each bill as `general_paid`. When the outstanding is unknown nothing is taken off (the caller has
 * a load error to show, not a zero).
 *
 * @param {object[]} bills  rows with `open_amount`, oldest first
 * @param {number|null} outstanding  the supplier's balance (opening balance and returns included)
 * @returns {object[]} every bill with `general_paid` and a reduced `open_amount`
 */
const coverBillsWithGeneralPayments = (bills = [], outstanding) => {
  const rows = Array.isArray(bills) ? bills : [];
  const rawTotal = round2(rows.reduce((sum, bill) => sum + finiteOr(bill?.open_amount, 0), 0));
  const owed = Number.isFinite(Number(outstanding)) && outstanding !== null ? Math.max(0, Number(outstanding)) : null;
  let excess = owed === null ? 0 : round2(Math.max(0, rawTotal - owed));
  return rows.map((bill) => {
    const open = round2(finiteOr(bill?.open_amount, 0));
    const covered = round2(Math.min(Math.max(0, open), excess));
    excess = round2(excess - covered);
    return { ...bill, general_paid: covered, open_amount: round2(open - covered) };
  });
};

module.exports = {
  MONEY_TOLERANCE,
  rebateDays,
  pickRebateRule,
  decidePaidNowRebate,
  settleBillRebate,
  applyRebateToLines,
  coverBillsWithGeneralPayments,
  formatRupees,
};
