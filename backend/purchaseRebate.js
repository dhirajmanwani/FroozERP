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
 * A rule may carry a formula instead (2 Dec 2026, `rebate_rules.formula`, `rebateFormula.js`): what
 * is PAID for the bill, such as `amount × 105 / 107`, and the rebate is gross - that. When it has
 * one the formula decides the rebate and the percent is not used; the percent recorded on the bill
 * or payment is then the effective one (rebate / gross, 3 dp), with the formula text kept beside it.
 * A formula that cannot be worked out is a refusal (`REBATE_FORMULA_INVALID`), never a rebate of 0.
 *
 * "No mandi tax no rebate" (the owner, 27 Dec 2026). A bill the "No mandi tax on this one" tick
 * exempts earns no rebate at all -- not when it is saved, and not when a credit bill of it is later
 * cleared by a payment in Accounts. The rebate is the mandi's own concession on a mandi bill (the
 * slabs are even written as formulas over the tax, `amount x 105 / 107`), so a load that came in
 * outside that tax has nothing to be rebated. The flag travels with the bill (`purchases.
 * mandi_tax_exempt`), so a payment recorded weeks later honours the tick the bill was saved with. A
 * rebate the owner typed is refused on such a bill rather than quietly dropped to 0.
 *
 * Numbers that can legitimately be 0 (`pay_within_days` 0 is the "Same Day" rule) are picked with
 * explicit `Number.isFinite` checks, never `??` or `||`. Money rounds to 2 dp, half away from zero,
 * and the unit cost to 4 dp, exactly like `roundCurrency` / `roundUnitCost` in server.js.
 */

const { isBlankRebateFormula, evaluateRebateFormula, parseRebateFormula, formulaRupees } = require("./rebateFormula");

/** Payments within half a paisa of the target count as the target. */
const MONEY_TOLERANCE = 0.005;
const DAY_MS = 24 * 60 * 60 * 1000;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const round3 = (value) => Math.round((Number(value) + Number.EPSILON) * 1000) / 1000;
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

/** The rule's formula text, or "" when it has none (blank means "use the percent"). */
const ruleFormula = (rule) => {
  const formula = rule && typeof rule === "object" ? rule.formula : undefined;
  return isBlankRebateFormula(formula) ? "" : String(formula).trim();
};

/**
 * The rule a payment `days` after arrival earns: among active rules, the smallest
 * `pay_within_days` that is >= days; two rules with the same window go to the higher percent. A
 * rule whose `pay_within_days` is missing or blank is skipped, never read as 0, and so is one with
 * no `rebate_percent` unless it has a formula (a formula rule's percent is not used).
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
    const stated = finiteOr(field(rule, "rebate_percent", "rebatePercent"), Number.NaN);
    const hasFormula = ruleFormula(rule) !== "";
    if (!hasFormula && (!Number.isFinite(stated) || stated < 0)) continue;
    const percent = Number.isFinite(stated) && stated >= 0 ? stated : 0;
    // Two rules with the same window: the higher percent wins (then the first listed), so the
    // answer does not depend on the order the rules came in.
    const bestPercent = best ? finiteOr(field(best, "rebate_percent", "rebatePercent"), 0) : Number.NEGATIVE_INFINITY;
    if (within < bestWithin || (within === bestWithin && percent > bestPercent)) {
      best = rule;
      bestWithin = within;
    }
  }
  if (!best) return none;
  const percent = finiteOr(field(best, "rebate_percent", "rebatePercent"), 0);
  return { rule: best, percent: percent >= 0 ? percent : 0 };
};

/**
 * The rebate `rule` gives on `grossAmount`: by its formula when it has one, else by its percent
 * exactly as before (round2(gross x % / 100)).
 *
 * @returns {{rebateAmount: number, percent: number, formula: string|null,
 *            error: null | {code: string, message: string}}}
 *   `percent` is the rule's own percent, or for a formula the effective one (rebate / gross, 3 dp).
 *   `formula` is the formula as the app writes it (`amount × 105 / 107`), null for a percent rule.
 *   `error` when the formula cannot be worked out or gives a rebate below 0 or above the bill.
 */
const ruleRebate = (rule, grossAmount) => {
  const gross = round2(finiteOr(grossAmount, 0));
  const formula = ruleFormula(rule);
  if (!formula) {
    const percent = Math.max(0, finiteOr(field(rule, "rebate_percent", "rebatePercent"), 0));
    return { rebateAmount: round2(gross * percent / 100), percent, formula: null, error: null };
  }
  const name = String((rule && rule.rule_name) || "").trim() || "this slab";
  const refuse = (reason) => ({
    rebateAmount: 0,
    percent: 0,
    formula: parseRebateFormula(formula).normalized || formula,
    error: {
      code: "REBATE_FORMULA_INVALID",
      message: `The rebate formula for "${name}" cannot be worked out: ${reason} Fix it in Settings, Supplier Rebate.`,
    },
  });
  const result = evaluateRebateFormula(formula, gross);
  if (!result.ok) return refuse(result.error);
  if (result.rebate < 0 || result.rebate > gross) {
    return refuse(`on this bill of ${formulaRupees(gross)} it gives ${formulaRupees(result.payable)} to pay.`);
  }
  return {
    rebateAmount: result.rebate,
    percent: gross > 0 ? round3(result.rebate * 100 / gross) : 0,
    formula: result.normalized,
    error: null,
  };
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
 * @returns {{days: number, rule: object|null, percent: number, formula: string|null,
 *            rebateAmount: number, netPayable: number, applies: boolean, reason: string|null,
 *            error: null | {code: string, message: string}}}
 *   `reason` is null when the rebate applies, else one of "MANDI_TAX_EXEMPT", "CREDIT",
 *   "INVALID_DATE", "NO_RULE", "NOT_PAID_IN_FULL", "BAD_FORMULA". When it does not apply, `rule` is null, `percent` 0 and
 *   `formula` null. "BAD_FORMULA" carries `error`, and the bill must be refused with it: a rebate
 *   that could not be worked out is not a rebate of nothing.
 */
const decidePaidNowRebate = ({ rules, purchaseType, arrivalDate, paymentDate, grossAmount, paidAmount, mandiTaxExempt = false } = {}) => {
  const gross = round2(finiteOr(grossAmount, 0));
  const paid = finiteOr(paidAmount, 0);
  const noRebate = (reason, days, error = null) => ({
    days,
    rule: null,
    percent: 0,
    formula: null,
    rebateAmount: 0,
    netPayable: gross,
    applies: false,
    reason,
    error,
  });
  const type = String(purchaseType || "").trim().toUpperCase();
  const hasPaymentDate = paymentDate !== null && paymentDate !== undefined && String(paymentDate).trim() !== "";
  const days = rebateDays(arrivalDate, hasPaymentDate ? paymentDate : arrivalDate);
  // "No mandi tax no rebate", before the payment type, the dates and the rules are looked at: a bill
  // billed without mandi tax earns nothing on "Paid now" and is promised nothing on credit. Its own
  // reason, never a rebate of 0%, so the screen can say why and the bill's rule columns stay empty
  // ("Rebate when paid" would promise a rebate the payment in Accounts will never give).
  if (mandiTaxExempt === true) return noRebate("MANDI_TAX_EXEMPT", Number.isFinite(days) ? days : Number.NaN);
  if (type !== "CASH") return noRebate("CREDIT", Number.isFinite(days) ? days : Number.NaN);
  if (!Number.isFinite(days)) return noRebate("INVALID_DATE", Number.NaN);
  const { rule } = pickRebateRule(rules, days);
  if (!rule) return noRebate("NO_RULE", days);
  const earned = ruleRebate(rule, gross);
  if (earned.error) return noRebate("BAD_FORMULA", days, earned.error);
  const rebateAmount = earned.rebateAmount;
  const netPayable = round2(gross - rebateAmount);
  if (paid + MONEY_TOLERANCE < netPayable) return noRebate("NOT_PAID_IN_FULL", days);
  return {
    days,
    rule,
    percent: earned.percent,
    formula: earned.formula,
    rebateAmount,
    netPayable,
    applies: true,
    reason: null,
    error: null,
  };
};

/**
 * What a supplier payment recorded against one completed bill does to that bill.
 *
 *   open           = gross - bill rebate - paid on the bill - every active linked payment
 *                    (its payment and its rebate)
 *   potential      = min(open, max(0, round2(gross x rule% / 100), or the rule's formula rebate,
 *                    - bill rebate - linked rebates)),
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
  // The tick the bill was saved with (27 Dec 2026). It travels with the bill, so the payment that
  // clears a credit bill weeks later honours it.
  const exemptBill = field(bill, "mandiTaxExempt", "mandi_tax_exempt") === true;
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
    formula: null,
    potential: 0,
    amountToSettle: open,
    settles: false,
    rebateAmount: 0,
    refusal: null,
  };
  if (!Number.isFinite(days)) {
    return { ...base, refusal: { code: "INVALID_PAYMENT_DATE", message: "Enter the payment date." } };
  }
  // No mandi tax on the bill, so no rule is looked at at all: nothing is earned, `amountToSettle`
  // stays the whole open amount, and the payment itself is still accepted.
  const { rule } = exemptBill ? { rule: null } : pickRebateRule(rules, days);
  const earned = rule ? ruleRebate(rule, gross) : null;
  if (earned && earned.error) {
    return { ...base, rule, formula: earned.formula, refusal: earned.error };
  }
  // Never more than is open: a rebate cannot take a bill below zero (a back-dated clearing payment
  // can pick a richer rule than the part payments before it).
  const potential = rule
    ? Math.min(Math.max(0, open), Math.max(0, round2(earned.rebateAmount - billRebate - linkedRebate)))
    : 0;
  const amountToSettle = round2(open - potential);
  const decided = {
    ...base,
    rule,
    percent: rule ? earned.percent : 0,
    formula: rule ? earned.formula : null,
    potential,
    amountToSettle,
  };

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
 * Share a bill-level rebate across the bill's lines.
 *
 * `rebate` is either the bill's rebate amount as decided (`{ rebateAmount }`, the way the server
 * calls it, so a formula rule's rebate is shared exactly and never re-derived from a rounded
 * percent), or a percent (a number), which is worked out once on the whole bill's gross. Either
 * way it is shared by each line's gross with the last line taking the remainder, so the lines
 * always add up to the bill to the paisa. Each line's net is its gross less its share, and its
 * landed unit cost is net / quantity, rounded to 4 dp as `buildPurchaseFinancials` always did. For
 * one line and a percent this is exactly `round2(gross x % / 100)`.
 *
 * @param {{grossAmount: number, quantity: number}[]} lines
 * @param {number | {rebateAmount: number}} rebate
 * @returns {{rebateAmount: number, netPayable: number, effectiveCostPerUnit: number}[]}
 */
const applyRebateToLines = (lines, rebate) => {
  const list = Array.isArray(lines) ? lines : [];
  const grosses = list.map((line) => round2(finiteOr(field(line, "grossAmount", "gross_amount"), 0)));
  const grossTotal = round2(grosses.reduce((sum, gross) => sum + gross, 0));
  let billRebate = 0;
  if (rebate && typeof rebate === "object") {
    const amount = finiteOr(rebate.rebateAmount, 0);
    // Never below 0 nor above the bill: a share cannot make a line's net negative overall.
    billRebate = round2(Math.min(Math.max(0, amount), Math.max(0, grossTotal)));
  } else {
    const rate = finiteOr(rebate, 0);
    billRebate = rate > 0 ? round2(grossTotal * rate / 100) : 0;
  }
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

/**
 * A rebate typed by the owner (3 Dec 2026). The owner: "rebate dete time ... bar de do jisme me
 * manually b daal saku ... automatic rebate if the bar of the rebate is empty or else I can type the
 * rebate." An empty box keeps every rule above exactly as it was; a typed amount in rupees replaces
 * the automatic rebate for that bill or that payment.
 *
 * Mirrored in `frontend/src/local/purchaseRebate.js` (same names, same numbers).
 */
const MANUAL_REBATE_RULE_NAME = "Manual rebate";

/** Said wherever a rebate is refused because the bill carries no mandi tax (27 Dec 2026). */
const MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE =
  "Mandi tax is not charged on this bill, so it earns no rebate. Untick \"No mandi tax on this one\" if the rebate should apply.";

/** True for an empty rebate box: missing, null, or only spaces. */
const isBlankManualRebate = (value) => value === undefined || value === null || String(value).trim() === "";

/**
 * Read the rebate box.
 *
 * @returns {{given: boolean, amount: number|null, error: null | {code: string, message: string}}}
 *   `given` false for an empty box (the automatic rebate). Anything that is not a number of rupees
 *   0 or more is an error, never read as 0 or as "automatic": a typed "abc" or "-5" is refused.
 */
const readManualRebate = (value) => {
  if (isBlankManualRebate(value)) return { given: false, amount: null, error: null };
  const textValue = String(value).trim().replace(/,/g, "").replace(/^₹\s*/, "");
  const parsed = /^\d+(\.\d+)?$|^\.\d+$/.test(textValue) ? Number(textValue) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) {
    return {
      given: false,
      amount: null,
      error: {
        code: "INVALID_MANUAL_REBATE",
        message: "Enter the rebate in rupees, such as 150, or leave the rebate box empty for the automatic rebate.",
      },
    };
  }
  return { given: true, amount: round2(parsed), error: null };
};

/**
 * The rebate on a bill when the owner typed it, in the shape `decidePaidNowRebate` returns, so the
 * same writers take it. It applies whatever the bill's payment ("Paid now" or credit) and whatever
 * the days: the owner typed it on purpose. The percent is the effective one (rebate / gross, 3 dp),
 * there is no formula, and the rule is "Manual rebate" with no rule id.
 *
 * A rebate above the bill's gross is refused (`MANUAL_REBATE_TOO_HIGH`), and so is any rebate at all
 * on a bill the mandi tax tick exempts (`MANDI_TAX_EXEMPT_NO_REBATE`).
 */
const decideManualBillRebate = ({ grossAmount, manualAmount, mandiTaxExempt = false } = {}) => {
  const gross = round2(finiteOr(grossAmount, 0));
  const amount = round2(finiteOr(manualAmount, Number.NaN));
  const rule = { id: null, rule_name: MANUAL_REBATE_RULE_NAME, pay_within_days: undefined, manual: true };
  // "No mandi tax no rebate" (27 Dec 2026). A typed rebate on a bill with no mandi tax is refused,
  // not silently dropped: the owner typed a figure, and a figure that quietly becomes zero is worse
  // than being told it cannot stand.
  if (mandiTaxExempt === true) {
    return {
      days: Number.NaN, rule: null, percent: 0, formula: null, rebateAmount: 0, netPayable: gross,
      applies: false, manual: true, reason: "MANDI_TAX_EXEMPT",
      error: { code: "MANDI_TAX_EXEMPT_NO_REBATE", message: MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE },
    };
  }
  if (!Number.isFinite(amount) || amount < 0) {
    return {
      days: Number.NaN, rule: null, percent: 0, formula: null, rebateAmount: 0, netPayable: gross,
      applies: false, manual: true, reason: "BAD_MANUAL_REBATE",
      error: {
        code: "INVALID_MANUAL_REBATE",
        message: "Enter the rebate in rupees, such as 150, or leave the rebate box empty for the automatic rebate.",
      },
    };
  }
  if (amount > gross + MONEY_TOLERANCE) {
    return {
      days: Number.NaN, rule: null, percent: 0, formula: null, rebateAmount: 0, netPayable: gross,
      applies: false, manual: true, reason: "MANUAL_REBATE_TOO_HIGH",
      error: {
        code: "MANUAL_REBATE_TOO_HIGH",
        message: `The rebate of ${formatRupees(amount)} is more than this bill of ${formatRupees(gross)}. Enter a smaller rebate, or leave the box empty for the automatic rebate.`,
      },
    };
  }
  return {
    days: Number.NaN,
    rule,
    percent: gross > 0 ? round3(amount * 100 / gross) : 0,
    formula: null,
    rebateAmount: amount,
    netPayable: round2(gross - amount),
    applies: true,
    manual: true,
    reason: null,
    error: null,
  };
};

/**
 * A payment against one bill with a typed rebate. The automatic rule is not used: the typed rebate
 * is what the bill gets with this payment, and the payment and the rebate together may not be more
 * than is open on the bill (`open`, the same open amount `settleBillRebate` works out). A typed
 * rebate may come with a part payment; the bill is settled when the two cover what is open.
 *
 * @returns {{open: number, days: number, percent: number, rebateAmount: number, settles: boolean,
 *            refusal: null | {code: string, message: string}}}
 */
const settleBillManualRebate = ({ bill = {}, paymentDate, paymentAmount, manualRebate } = {}) => {
  const exemptBill = field(bill, "mandiTaxExempt", "mandi_tax_exempt") === true;
  const gross = round2(finiteOr(field(bill, "grossAmount", "gross_amount"), 0));
  const open = round2(
    gross
    - round2(finiteOr(field(bill, "rebateAmount", "rebate_amount"), 0))
    - round2(finiteOr(field(bill, "paidAmount", "paid_amount"), 0))
    - round2(finiteOr(field(bill, "linkedPaid", "linked_paid"), 0))
    - round2(finiteOr(field(bill, "linkedRebate", "linked_rebate"), 0))
    - round2(finiteOr(field(bill, "generalPaid", "general_paid"), 0))
  );
  const days = rebateDays(field(bill, "purchaseDate", "purchase_date"), paymentDate);
  const payment = finiteOr(paymentAmount, Number.NaN);
  const rebate = round2(finiteOr(manualRebate, Number.NaN));
  const base = { open, days, percent: 0, rebateAmount: 0, settles: false, refusal: null };
  if (!Number.isFinite(days)) {
    return { ...base, refusal: { code: "INVALID_PAYMENT_DATE", message: "Enter the payment date." } };
  }
  if (open <= MONEY_TOLERANCE) {
    return {
      ...base,
      refusal: {
        code: "BILL_ALREADY_SETTLED",
        message: "This bill is already settled. Record the payment without choosing a bill, or choose another bill.",
      },
    };
  }
  if (!Number.isFinite(rebate) || rebate < 0) {
    return {
      ...base,
      refusal: {
        code: "INVALID_MANUAL_REBATE",
        message: "Enter the rebate in rupees, such as 150, or leave the rebate box empty for the automatic rebate.",
      },
    };
  }
  // "No mandi tax no rebate" (27 Dec 2026): a typed rebate against a bill with no mandi tax. Only the
  // rebate is refused -- the payment itself is fine, and a rebate of exactly 0 must pass, because the
  // day-payment screen calls this with 0 purely to measure what is open on each bill.
  if (exemptBill && round2(rebate) > 0) {
    return { ...base, refusal: { code: "MANDI_TAX_EXEMPT_NO_REBATE", message: MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE } };
  }
  if (!Number.isFinite(payment) || payment < 0) {
    return { ...base, refusal: { code: "INVALID_PAYMENT_AMOUNT", message: "Enter the amount paid." } };
  }
  if (round2(payment + rebate) > open + MONEY_TOLERANCE) {
    return {
      ...base,
      refusal: {
        code: "PAYMENT_EXCEEDS_BILL",
        message: `This bill has only ${formatRupees(open)} open, and ${formatRupees(payment)} paid with a ${formatRupees(rebate)} rebate is more than that. `
          + `Pay ${formatRupees(Math.max(0, round2(open - rebate)))} with this rebate, or record the rest without choosing a bill.`,
      },
    };
  }
  return {
    ...base,
    percent: gross > 0 ? round3(rebate * 100 / gross) : 0,
    rebateAmount: rebate,
    settles: round2(payment + rebate) + MONEY_TOLERANCE >= open,
  };
};

/**
 * Share `total` over `amounts` in proportion to them, each share rounded to the paisa and the last
 * taking the remainder, so the shares add up to `total` exactly. With nothing to share by (every
 * amount 0), the whole total is on the last.
 */
const splitByAmounts = (total, amounts = []) => {
  const list = (Array.isArray(amounts) ? amounts : []).map((value) => Math.max(0, round2(finiteOr(value, 0))));
  const whole = round2(finiteOr(total, 0));
  const sum = round2(list.reduce((acc, value) => acc + value, 0));
  let used = 0;
  return list.map((value, index) => {
    const isLast = index === list.length - 1;
    const share = isLast ? round2(whole - used) : sum > 0 ? round2(whole * value / sum) : 0;
    used = round2(used + share);
    return share;
  });
};

module.exports = {
  MONEY_TOLERANCE,
  MANUAL_REBATE_RULE_NAME,
  MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE,
  rebateDays,
  pickRebateRule,
  ruleRebate,
  decidePaidNowRebate,
  settleBillRebate,
  applyRebateToLines,
  coverBillsWithGeneralPayments,
  formatRupees,
  isBlankManualRebate,
  readManualRebate,
  decideManualBillRebate,
  settleBillManualRebate,
  splitByAmounts,
};
