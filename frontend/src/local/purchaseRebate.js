/**
 * The supplier rebate, picked automatically by how quickly the supplier was paid.
 *
 * The owner's rules (Nov 2026), pinned by `purchaseRebate.test.mjs` and mirrored line for line in
 * `backend/purchaseRebate.js`, which decides the money that is actually saved:
 *
 *   1. Days are counted from the goods' **arrival** (`purchases.purchase_date`) to the payment date,
 *      in whole days on the calendar date. A payment dated before the arrival counts as 0 days.
 *      `bill_date` is never the anchor: Complete Bill sets it to the completion day, which would
 *      quietly give every late-completed bill extra days.
 *   2. The rule is the active one with the **smallest** `pay_within_days` that is still >= the days.
 *      None left means no rebate (0%).
 *   3. The rebate is a percentage of the whole bill's gross: fruit, mandi tax, freight, labour,
 *      other charges and crate charges.
 *   4. "Paid now": the rebate applies only when the amount paid covers the bill after the rebate.
 *      A short payment gets no rebate, and the shortfall is owed on the full gross.
 *   5. "Credit (pay later)": no rebate when the bill is saved. It is decided by the payment in
 *      Accounts that clears the bill (`settleBillRebate`).
 *   6. "No mandi tax no rebate" (owner, 27 Dec 2026). A bill the "No mandi tax on this one" tick
 *      exempts earns no rebate at all -- not when it is saved, and not when a credit bill of it is
 *      later cleared in Accounts. The rebate is the mandi's own concession on a mandi bill (the
 *      slabs are even written as formulas over the tax, `amount x 105 / 107`), so a load that came
 *      in outside that tax has nothing to be rebated. The flag travels with the bill, so a payment
 *      recorded weeks later honours the tick the bill was saved with.
 *
 * A date that is missing or not a real date is its own state (`BAD_DATE`). It is never shown as
 * "0%": a rebate that could not be worked out is not a rebate of nothing.
 *
 * A rule may carry a formula instead of its percent (2 Dec 2026, `rebateFormula.js`): what is PAID
 * for the bill, such as `amount × 105 / 107`; the rebate is gross - that. When it has one the
 * formula decides and the percent is not used; `percent` is then the effective one (rebate / gross,
 * 3 dp) and `formula` carries the text. A formula that cannot be worked out is `BAD_FORMULA`, never
 * a rebate of 0.
 */
import { evaluateRebateFormula, formulaRupees, isBlankRebateFormula, parseRebateFormula } from "./rebateFormula.js";

/** Paisa tolerance when comparing two rupee amounts. */
export const MONEY_TOLERANCE = 0.005;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A finite number, or NaN. Unlike `Number()`, an empty box or a null is not a zero. */
const finiteOrNaN = (value) => {
  if (value === null || value === undefined) return Number.NaN;
  if (typeof value === "string" && value.trim() === "") return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

/** A finite number, or 0 for an amount that is absent. Only for money fields where absent means none. */
const amountOrZero = (value) => {
  const parsed = finiteOrNaN(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Money rounds to 2 decimals; the EPSILON nudge keeps 1.005 from rounding down. */
export const roundMoney = (value) => {
  const number = amountOrZero(value);
  const sign = number < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(number) + Number.EPSILON) * 100)) / 100;
};

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

const defaultMoney = (value) => `₹${roundMoney(value).toFixed(2)}`;

/**
 * The calendar day of a date key ("2026-11-30") or an ISO text ("2026-11-30T00:00:00"), as a UTC
 * day number, or NaN. Only the first ten characters are read: Postgres DATE columns arrive as text.
 * "2026-02-30" is NaN, not 2 March.
 */
const utcDay = (value) => {
  const key = text(value).slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return Number.NaN;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return Number.NaN;
  }
  return time / DAY_MS;
};

/** True for a real calendar date ("YYYY-MM-DD", optionally followed by a time). */
export const isRebateDate = (value) => Number.isFinite(utcDay(value));

/**
 * Whole days from `fromDateKey` (arrival) to `toDateKey` (payment). NaN when either date is missing
 * or not a real date. Negative clamps to 0.
 */
export const rebateDays = (fromDateKey, toDateKey) => {
  const from = utcDay(fromDateKey);
  const to = utcDay(toDateKey);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return Number.NaN;
  return Math.max(0, Math.round(to - from));
};

/** The rule's formula text, or "" when it has none (blank means "use the percent"). */
const ruleFormula = (rule) => (isBlankRebateFormula(rule?.formula) ? "" : String(rule.formula).trim());

/**
 * The rule for a payment made `days` after arrival.
 *
 * Active rules only (`active !== false`). Among those with `pay_within_days >= days`, the smallest
 * `pay_within_days` wins; a tie goes to the higher percentage. A rule whose days are missing is
 * skipped, never read as 0 days (`pay_within_days` 0 is a real "same day" rule), and so is one with
 * no percentage unless it has a formula (a formula rule's percentage is not used).
 *
 * @returns {{ rule: object|null, percent: number }}
 */
export const pickRebateRule = (rules, days) => {
  const elapsed = finiteOrNaN(days);
  if (!Number.isFinite(elapsed)) return { rule: null, percent: 0 };
  let best = null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || rule.active === false) continue;
    const within = finiteOrNaN(rule.pay_within_days);
    const stated = finiteOrNaN(rule.rebate_percent);
    const hasFormula = ruleFormula(rule) !== "";
    if (!Number.isFinite(within)) continue;
    if (!hasFormula && (!Number.isFinite(stated) || stated < 0)) continue;
    const percent = Number.isFinite(stated) && stated >= 0 ? stated : 0;
    if (within < elapsed) continue;
    if (!best || within < best.within || (within === best.within && percent > best.percent)) {
      best = { rule, within, percent };
    }
  }
  return best ? { rule: best.rule, percent: best.percent } : { rule: null, percent: 0 };
};

const roundPercent = (value) => Math.round((value + Number.EPSILON) * 1000) / 1000;

/**
 * The rebate `rule` gives on `grossAmount`: by its formula when it has one, else by its percent
 * exactly as before. Mirrors `ruleRebate` in `backend/purchaseRebate.js`.
 *
 * @returns {{ rebateAmount: number, percent: number, formula: string, error: string }}
 *   `formula` is the formula as the app writes it ("" for a percent rule); `error` a plain sentence
 *   when the formula cannot be worked out or gives a rebate below 0 or above the bill.
 */
export const ruleRebate = (rule, grossAmount) => {
  const gross = roundMoney(grossAmount);
  const formula = ruleFormula(rule);
  if (!formula) {
    const stated = finiteOrNaN(rule?.rebate_percent);
    const percent = Number.isFinite(stated) && stated > 0 ? stated : 0;
    return { rebateAmount: roundMoney(gross * percent / 100), percent, formula: "", error: "" };
  }
  const name = text(rule?.rule_name) || "this slab";
  const refuse = (reason) => ({
    rebateAmount: 0,
    percent: 0,
    formula: parseRebateFormula(formula).normalized || formula,
    error: `The rebate formula for "${name}" cannot be worked out: ${reason} Fix it in Settings, Supplier Rebate.`,
  });
  const result = evaluateRebateFormula(formula, gross);
  if (!result.ok) return refuse(result.error);
  if (result.rebate < 0 || result.rebate > gross) {
    return refuse(`on this bill of ${formulaRupees(gross)} it gives ${formulaRupees(result.payable)} to pay.`);
  }
  return {
    rebateAmount: result.rebate,
    percent: gross > 0 ? roundPercent(result.rebate * 100 / gross) : 0,
    formula: result.normalized,
    error: "",
  };
};

/** Which date stops a rebate from being worked out: "ARRIVAL", "PAYMENT", or "" when both are fine. */
const dateProblem = (arrivalDate, paymentDate) => {
  if (!isRebateDate(arrivalDate)) return "ARRIVAL";
  if (!isRebateDate(paymentDate)) return "PAYMENT";
  return "";
};

/**
 * The rebate on a bill being saved in Purchase Entry.
 *
 * @returns {{
 *   status: "MANDI_TAX_EXEMPT"|"CREDIT"|"BAD_DATE"|"BAD_FORMULA"|"APPLIED"|"NO_RULE"|"ZERO_RULE"|"NOT_PAID_IN_FULL",
 *   applies: boolean, days: number|null, rule: object|null, percent: number, formula: string,
 *   candidateRebate: number, amountDue: number, rebateAmount: number, netPayable: number,
 *   paidAmount: number, dateProblem: string, formulaError: string
 * }}
 * `percent` is the rule's percentage (for a formula rule the effective one) only when the rebate
 * applies, so a summary never shows a percentage next to a rebate of ₹0; `formula` likewise.
 * `candidateRebate` and `amountDue` say what full payment would have earned. "BAD_FORMULA" is a
 * formula that cannot be worked out on this bill (`formulaError` says why); the server refuses
 * such a bill, so it is never shown as a rebate of ₹0.
 */
export const decidePaidNowRebate = ({ rules, purchaseType, arrivalDate, paymentDate, grossAmount, paidAmount, mandiTaxExempt = false } = {}) => {
  const gross = roundMoney(grossAmount);
  const paid = roundMoney(paidAmount);
  const none = {
    applies: false,
    days: null,
    rule: null,
    percent: 0,
    formula: "",
    candidateRebate: 0,
    amountDue: gross,
    rebateAmount: 0,
    netPayable: gross,
    paidAmount: paid,
    dateProblem: "",
    formulaError: "",
  };
  // Rule 6, before anything else: a bill with no mandi tax earns no rebate, on "Paid now" or on
  // credit. Its own state, never a bare 0%, so the screen can say why and a credit bill is not
  // promised a rebate at payment time that it will never get.
  if (mandiTaxExempt === true) {
    return { ...none, status: "MANDI_TAX_EXEMPT", paidAmount: purchaseType === "CASH" ? paid : 0 };
  }
  if (purchaseType !== "CASH") return { ...none, status: "CREDIT", paidAmount: 0 };

  const problem = dateProblem(arrivalDate, paymentDate);
  if (problem) return { ...none, status: "BAD_DATE", dateProblem: problem };

  const days = rebateDays(arrivalDate, paymentDate);
  const { rule } = pickRebateRule(rules, days);
  if (!rule) return { ...none, days, status: "NO_RULE" };
  const earned = ruleRebate(rule, gross);
  if (earned.error) return { ...none, days, rule, status: "BAD_FORMULA", formulaError: earned.error };
  const candidateRebate = earned.rebateAmount;
  const amountDue = roundMoney(gross - candidateRebate);
  const base = { ...none, days, rule, candidateRebate, amountDue };
  if (candidateRebate <= 0) return { ...base, status: "ZERO_RULE", formula: earned.formula };
  if (paid + MONEY_TOLERANCE >= amountDue) {
    return {
      ...base,
      status: "APPLIED",
      applies: true,
      percent: earned.percent,
      formula: earned.formula,
      rebateAmount: candidateRebate,
      netPayable: amountDue,
    };
  }
  return { ...base, status: "NOT_PAID_IN_FULL" };
};

/**
 * What "Paid now" fills in by itself: the bill after the automatic rebate for that payment date.
 * The whole gross when the dates cannot be read (the rebate line then shows the date problem).
 */
export const paidNowAmountDue = ({ rules, arrivalDate, paymentDate, grossAmount, mandiTaxExempt = false } = {}) => (
  decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate, paymentDate, grossAmount, paidAmount: 0, mandiTaxExempt }).amountDue
);

/**
 * A payment made in Accounts against one completed bill.
 *
 * `bill` is a row of GET /accounts/supplier-open-bills:
 * `{ purchase_date, gross_amount, rebate_amount, paid_amount, linked_paid, linked_rebate, general_paid }`.
 * `general_paid` is the part the supplier's general payments (no bill chosen) already covered.
 *
 * - open = gross − bill rebate − paid with the bill − paid against it since − rebate given against it
 * - potential = the rule's rebate on the whole gross, less any rebate the bill already carries
 *   (an old credit bill completed with a rebate keeps it; nothing is counted twice). Never more than
 *   what is open, so a rebate can never leave the supplier owing the shop.
 * - amountToSettle = open − potential: the payment that clears the bill.
 * - Only a payment that clears the bill earns the rebate. A smaller one counts towards clearing it
 *   and earns nothing; a larger one is refused (the rest is a payment without a bill).
 *
 * @returns {{ status: string, open: number, days: number|null, rule: object|null, percent: number,
 *   potential: number, amountToSettle: number, settles: boolean, rebateAmount: number,
 *   paymentAmount: number, refusal: string, dateProblem: string }}
 */
export const settleBillRebate = ({ rules, bill, paymentDate, paymentAmount, money = defaultMoney } = {}) => {
  // Rule 6: the tick the bill was saved with. `mandi_tax_exempt` as the open-bills route sends it,
  // `mandiTaxExempt` as the server's own callers pass it.
  const exemptBill = bill?.mandi_tax_exempt === true || bill?.mandiTaxExempt === true;
  const gross = roundMoney(bill?.gross_amount);
  const open = roundMoney(
    gross
      - amountOrZero(bill?.rebate_amount)
      - amountOrZero(bill?.paid_amount)
      - amountOrZero(bill?.linked_paid)
      - amountOrZero(bill?.linked_rebate)
      - amountOrZero(bill?.general_paid)
  );
  const amount = finiteOrNaN(paymentAmount);
  const base = {
    open,
    days: null,
    rule: null,
    percent: 0,
    formula: "",
    potential: 0,
    amountToSettle: Math.max(0, open),
    settles: false,
    rebateAmount: 0,
    paymentAmount: Number.isFinite(amount) ? roundMoney(amount) : Number.NaN,
    refusal: "",
    dateProblem: "",
  };
  if (open <= MONEY_TOLERANCE) {
    return { ...base, status: "SETTLED", amountToSettle: 0, refusal: "This bill is already paid. Choose another bill, or pay without a bill." };
  }
  const problem = dateProblem(bill?.purchase_date, paymentDate);
  if (problem) {
    return {
      ...base,
      status: "BAD_DATE",
      dateProblem: problem,
      refusal: problem === "PAYMENT" ? "Choose the payment date." : "This bill has no arrival date, so its rebate cannot be worked out.",
    };
  }
  const days = rebateDays(bill.purchase_date, paymentDate);
  // No mandi tax on the bill, so no rule is looked at: the payment that clears it earns nothing.
  const { rule } = exemptBill ? { rule: null } : pickRebateRule(rules, days);
  const earned = rule ? ruleRebate(rule, gross) : { rebateAmount: 0, percent: 0, formula: "", error: "" };
  if (earned.error) {
    return { ...base, days, rule, status: "BAD_FORMULA", refusal: earned.error };
  }
  const potential = Math.min(
    open,
    Math.max(0, roundMoney(earned.rebateAmount - amountOrZero(bill?.rebate_amount) - amountOrZero(bill?.linked_rebate))),
  );
  const amountToSettle = roundMoney(open - potential);
  const decided = {
    ...base,
    days,
    rule,
    percent: potential > 0 ? earned.percent : 0,
    formula: potential > 0 ? earned.formula : "",
    potential,
    amountToSettle,
  };
  if (!Number.isFinite(amount) || amount < 0) {
    return { ...decided, status: "NO_AMOUNT", refusal: "Enter the amount paid." };
  }
  if (amount > amountToSettle + MONEY_TOLERANCE) {
    return {
      ...decided,
      status: "OVERPAY",
      refusal: potential > 0
        ? `This bill needs only ${money(amountToSettle)} to clear after the ${money(potential)} rebate. Record the rest as a payment without a bill.`
        : `This bill needs only ${money(amountToSettle)} to clear. Record the rest as a payment without a bill.`,
    };
  }
  if (amount + MONEY_TOLERANCE >= amountToSettle) {
    return {
      ...decided,
      status: potential > 0 ? "APPLIED" : exemptBill ? "MANDI_TAX_EXEMPT" : rule ? "ZERO_RULE" : "NO_RULE",
      settles: true,
      rebateAmount: potential,
    };
  }
  return { ...decided, status: "PART_PAYMENT" };
};

/** "2", "2.5" -- a NUMERIC(6,3) "2.000" read as a person writes it. */
const percentWords = (percent) => `${Number(amountOrZero(percent).toFixed(3))}%`;

const dayWords = (days) => (days === 0 ? "on the arrival day" : `${days} day${days === 1 ? "" : "s"} after arrival`);

const ruleName = (rule) => text(rule?.rule_name) || "Rebate";

/**
 * One plain sentence for the screen, from `decidePaidNowRebate` or `settleBillRebate`.
 *
 * @returns {{ text: string, isError: boolean }} `isError` for a state that must not be read as a
 * rebate of nothing: a date that cannot be read, an amount the bill cannot take, a bill already paid.
 *
 * `cashPurchase` only changes the words: a cash purchase reaches the exempt state by being cash,
 * not by anyone ticking anything, and "Mandi tax is not charged on this one" sends the reader
 * looking for a tick the screen does not offer (27 Dec 2026).
 */
export const rebateExplanation = (decision, { cashPurchase = false, money = defaultMoney } = {}) => {
  const status = decision?.status;
  const days = decision?.days;
  switch (status) {
    case "MANDI_TAX_EXEMPT":
      return {
        text: cashPurchase === true
          ? "Bought with cash on the spot, so there is no mandi tax and no rebate."
          : "Mandi tax is not charged on this one, so there is no rebate either.",
        isError: false,
      };
    case "CREDIT":
      return {
        text: "No rebate now. It is worked out when you pay this supplier in Accounts, counting days from the arrival date.",
        isError: false,
      };
    case "BAD_DATE":
      return {
        text: decision.dateProblem === "PAYMENT"
          ? "Rebate not worked out: enter the payment date."
          : "Rebate not worked out: enter the arrival date.",
        isError: true,
      };
    case "APPLIED":
      return {
        text: decision.formula
          ? `Paid ${dayWords(days)}: ${ruleName(decision.rule)} (pay ${decision.formula}), rebate ${money(decision.rebateAmount)}`
          : `Paid ${dayWords(days)}: ${ruleName(decision.rule)}, ${percentWords(decision.percent)} rebate ${money(decision.rebateAmount)}`,
        isError: false,
      };
    case "NO_RULE":
      return { text: `No rebate: paid ${dayWords(days)}`, isError: false };
    case "ZERO_RULE":
      return {
        text: decision.formula
          ? `No rebate: paid ${dayWords(days)} (${ruleName(decision.rule)}, pay ${decision.formula})`
          : `No rebate: paid ${dayWords(days)} (${ruleName(decision.rule)}, 0%)`,
        isError: false,
      };
    case "BAD_FORMULA":
      return { text: decision.formulaError || decision.refusal || "Rebate not worked out: the slab's formula cannot be used.", isError: true };
    case "NOT_PAID_IN_FULL":
      return {
        text: `No rebate: ${ruleName(decision.rule)} gives ${money(decision.candidateRebate)} only if ${money(decision.amountDue)} is paid in full.`,
        isError: false,
      };
    case "PART_PAYMENT":
      return {
        text: decision.potential > 0
          ? `No rebate: this payment does not clear the bill. Pay ${money(decision.amountToSettle)} to clear it and get ${money(decision.potential)} rebate.`
          : `No rebate: this payment does not clear the bill (paid ${dayWords(days)}).`,
        isError: false,
      };
    case "OVERPAY":
    case "SETTLED":
    case "NO_AMOUNT":
      return { text: decision.refusal, isError: true };
    default:
      return { text: "Rebate not worked out.", isError: true };
  }
};

/**
 * A rebate typed by the owner (3 Dec 2026): "automatic rebate if the bar of the rebate is empty or
 * else I can type the rebate." Mirrors the manual-rebate functions of `backend/purchaseRebate.js`
 * (same names, same numbers, same codes); the server decides what is saved and only the Owner or an
 * Admin may send a typed rebate (`MANUAL_REBATE_NOT_ALLOWED`).
 */
export const MANUAL_REBATE_RULE_NAME = "Manual rebate";

/** Said wherever a rebate is refused because the bill carries no mandi tax (rule 6). */
export const MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE =
  "Mandi tax is not charged on this bill, so it earns no rebate. Untick \"No mandi tax on this one\" if the rebate should apply.";

const MANUAL_REBATE_HELP = "Enter the rebate in rupees, such as 150, or leave the rebate box empty for the automatic rebate.";

const roundPercentOf = (part, whole) => (whole > 0 ? roundPercent(part * 100 / whole) : 0);

/** True for an empty rebate box: missing, null, or only spaces. */
export const isBlankManualRebate = (value) => value === undefined || value === null || String(value).trim() === "";

/**
 * Read the rebate box: `{ given: false }` when empty (the automatic rebate), the typed rupees when
 * it holds a number 0 or more, and an error (never "automatic", never 0) for anything else.
 *
 * @returns {{given: boolean, amount: number|null, error: null | {code: string, message: string}}}
 */
export const readManualRebate = (value) => {
  if (isBlankManualRebate(value)) return { given: false, amount: null, error: null };
  const textValue = String(value).trim().replace(/,/g, "").replace(/^₹\s*/, "");
  const parsed = /^\d+(\.\d+)?$|^\.\d+$/.test(textValue) ? Number(textValue) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { given: false, amount: null, error: { code: "INVALID_MANUAL_REBATE", message: MANUAL_REBATE_HELP } };
  }
  return { given: true, amount: roundMoney(parsed), error: null };
};

/**
 * The typed rebate on a bill being saved in Purchase Entry: it applies on "Paid now" and on credit,
 * whatever the days. Above the bill's gross it is refused (`MANUAL_REBATE_TOO_HIGH`).
 *
 * @returns {{applies: boolean, manual: true, rebateAmount: number, netPayable: number, percent: number,
 *   error: null | {code: string, message: string}}}
 */
export const decideManualBillRebate = ({ grossAmount, manualAmount, mandiTaxExempt = false, money = defaultMoney } = {}) => {
  const gross = roundMoney(grossAmount);
  const amount = finiteOrNaN(manualAmount);
  const refused = (code, message) => ({ applies: false, manual: true, rebateAmount: 0, netPayable: gross, percent: 0, error: { code, message } });
  // Rule 6. A typed rebate on a bill with no mandi tax is refused, not silently dropped: the owner
  // typed a figure, and a figure that quietly becomes zero is worse than being told it cannot stand.
  if (mandiTaxExempt === true) return refused("MANDI_TAX_EXEMPT_NO_REBATE", MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE);
  if (!Number.isFinite(amount) || amount < 0) return refused("INVALID_MANUAL_REBATE", MANUAL_REBATE_HELP);
  const rebate = roundMoney(amount);
  if (rebate > gross + MONEY_TOLERANCE) {
    return refused(
      "MANUAL_REBATE_TOO_HIGH",
      `The rebate of ${money(rebate)} is more than this bill of ${money(gross)}. Enter a smaller rebate, or leave the box empty for the automatic rebate.`,
    );
  }
  return { applies: true, manual: true, rebateAmount: rebate, netPayable: roundMoney(gross - rebate), percent: roundPercentOf(rebate, gross), error: null };
};

/**
 * A payment in Accounts against one bill with a typed rebate. The payment and the rebate together
 * may not be more than is open on the bill (open as in `settleBillRebate`); the bill is settled
 * when they cover it.
 *
 * @returns {{open: number, days: number, percent: number, rebateAmount: number, settles: boolean,
 *   refusal: null | {code: string, message: string}}}
 */
export const settleBillManualRebate = ({ bill, paymentDate, paymentAmount, manualRebate, money = defaultMoney } = {}) => {
  const exemptBill = bill?.mandi_tax_exempt === true || bill?.mandiTaxExempt === true;
  const gross = roundMoney(bill?.gross_amount);
  const open = roundMoney(
    gross
      - roundMoney(bill?.rebate_amount)
      - roundMoney(bill?.paid_amount)
      - roundMoney(bill?.linked_paid)
      - roundMoney(bill?.linked_rebate)
      - roundMoney(bill?.general_paid),
  );
  const days = rebateDays(bill?.purchase_date, paymentDate);
  const payment = finiteOrNaN(paymentAmount);
  const rebate = finiteOrNaN(manualRebate);
  const base = { open, days, percent: 0, rebateAmount: 0, settles: false, refusal: null };
  if (!Number.isFinite(days)) return { ...base, refusal: { code: "INVALID_PAYMENT_DATE", message: "Enter the payment date." } };
  if (open <= MONEY_TOLERANCE) {
    return {
      ...base,
      refusal: {
        code: "BILL_ALREADY_SETTLED",
        message: "This bill is already settled. Record the payment without choosing a bill, or choose another bill.",
      },
    };
  }
  if (!Number.isFinite(rebate) || rebate < 0) return { ...base, refusal: { code: "INVALID_MANUAL_REBATE", message: MANUAL_REBATE_HELP } };
  // Rule 6: a typed rebate against a bill with no mandi tax. Only a rebate is refused -- the
  // payment itself is fine, and an amount of 0 is how the day-payment screen measures what is open.
  if (exemptBill && roundMoney(rebate) > 0) {
    return { ...base, refusal: { code: "MANDI_TAX_EXEMPT_NO_REBATE", message: MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE } };
  }
  if (!Number.isFinite(payment) || payment < 0) return { ...base, refusal: { code: "INVALID_PAYMENT_AMOUNT", message: "Enter the amount paid." } };
  const typed = roundMoney(rebate);
  if (roundMoney(payment + typed) > open + MONEY_TOLERANCE) {
    return {
      ...base,
      refusal: {
        code: "PAYMENT_EXCEEDS_BILL",
        message: `This bill has only ${money(open)} open, and ${money(payment)} paid with a ${money(typed)} rebate is more than that. `
          + `Pay ${money(Math.max(0, roundMoney(open - typed)))} with this rebate, or record the rest without choosing a bill.`,
      },
    };
  }
  return {
    ...base,
    percent: roundPercentOf(typed, gross),
    rebateAmount: typed,
    settles: roundMoney(payment + typed) + MONEY_TOLERANCE >= open,
  };
};

/**
 * Share `total` over `amounts` in proportion to them, each share to the paisa and the last taking
 * the remainder, so the shares add up to `total` exactly. How a typed rebate for several bills paid
 * together is shared (by what is open on each).
 */
export const splitByAmounts = (total, amounts = []) => {
  const list = (Array.isArray(amounts) ? amounts : []).map((value) => Math.max(0, roundMoney(value)));
  const whole = roundMoney(total);
  const sum = roundMoney(list.reduce((acc, value) => acc + value, 0));
  let used = 0;
  return list.map((value, index) => {
    const isLast = index === list.length - 1;
    const share = isLast ? roundMoney(whole - used) : sum > 0 ? roundMoney(whole * value / sum) : 0;
    used = roundMoney(used + share);
    return share;
  });
};
