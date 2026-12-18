"use strict";

/*
 * GST: the rates, the arithmetic, and the summary a return is read off.
 *
 * READ THIS FIRST.
 *
 * The owner's specification says, in its own words: "Validate applicable GST rules with a qualified
 * Indian tax professional before production deployment." Nothing in this file is a substitute for
 * that, and nothing here runs until `accounting_settings.gst_enabled` is TRUE -- which the screen
 * refuses to set until the owner has recorded that a CA has seen the rates.
 *
 * ## The two assumptions a CA has to confirm
 *
 * 1. **Prices are GST-inclusive.** A fruit shop's board says ₹80 a kilo and the customer pays ₹80,
 *    so the tax is worked BACK out of the bill:
 *
 *        taxable value = total / (1 + rate/100)
 *        tax           = total - taxable value
 *
 *    The bill's total never changes, which is what makes this safe to switch on over a shop's
 *    existing prices. `gst_prices_include_tax` is a setting, not a buried assumption, because a CA
 *    may say otherwise for this shop.
 *
 * 2. **Intra-state unless the bill says otherwise.** CGST and SGST at half the rate each. IGST is
 *    carried for completeness and used only when a sale is marked inter-state.
 *
 * ## The one thing this file will not do
 *
 * It will not guess a rate. A product whose HSN code nobody has set has **no rate**, which is not
 * 0% -- most fresh fruit genuinely is 0%, and the two look identical in a total and mean entirely
 * different things on a return. An unset product is named, counted and reported, never quietly
 * taxed at nothing.
 */

const GST_CODES = Object.freeze({
  NOT_FOUND: "GST_RATE_NOT_FOUND",
  INVALID: "GST_INVALID_REQUEST",
  NOT_REVIEWED: "GST_NOT_REVIEWED_BY_PROFESSIONAL",
  ALREADY: "GST_RATE_ALREADY_EXISTS",
});

/** The six accounts, by what kind of tax and which side of the books. */
const GST_ACCOUNTS = Object.freeze({
  OUTPUT: Object.freeze({ CGST: "CGST_PAYABLE", SGST: "SGST_PAYABLE", IGST: "IGST_PAYABLE" }),
  INPUT: Object.freeze({ CGST: "CGST_INPUT", SGST: "SGST_INPUT", IGST: "IGST_INPUT" }),
});

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const toPaise = (rupees) => {
  const value = Number(rupees);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
};

const toRupees = (paise) => Math.round(Number(paise || 0)) / 100;

/** A number, or null when there isn't one. `Number(null)` is 0, which here would invent a rate. */
const rateOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
};

const trimmed = (value) => String(value === null || value === undefined ? "" : value).trim();

/**
 * Split a bill total into taxable value and tax, in paise.
 *
 * Paise throughout, and the taxable value is what is rounded: the tax is then the remainder, so the
 * two always add back to exactly the total the customer paid. Rounding the tax instead would leave
 * a paisa that belongs to nobody, and a bill whose legs do not add to its total is a bill the
 * balance trigger refuses.
 *
 * `interState` chooses IGST at the full rate over CGST and SGST at half each.
 */
const splitTax = ({ totalAmount, ratePercent, pricesIncludeTax = true, interState = false } = {}) => {
  const totalPaise = toPaise(totalAmount);
  if (!Number.isInteger(totalPaise) || totalPaise < 0) {
    return { error: "That is not an amount GST can be worked out of." };
  }
  const rate = rateOrNull(ratePercent);
  if (rate === null) {
    // Not an error with a number in it: a missing rate has to stay missing all the way up, or it
    // becomes 0% somewhere and a return gets filed off it.
    return { error: "No GST rate has been set for this. A rate of nothing and no rate at all are different things." };
  }
  if (totalPaise === 0 || rate === 0) {
    return {
      taxablePaise: totalPaise,
      taxPaise: 0,
      ratePercent: rate,
      parts: interState ? { IGST: 0 } : { CGST: 0, SGST: 0 },
      interState,
    };
  }
  const taxablePaise = pricesIncludeTax
    ? Math.round(totalPaise / (1 + rate / 100))
    : totalPaise;
  const taxPaise = pricesIncludeTax
    ? totalPaise - taxablePaise
    : Math.round((totalPaise * rate) / 100);

  // Half each, and the odd paisa goes to CGST so the two always add to the whole. Which half takes
  // it is arbitrary; that it is never dropped is not.
  const parts = interState
    ? { IGST: taxPaise }
    : { CGST: taxPaise - Math.floor(taxPaise / 2), SGST: Math.floor(taxPaise / 2) };
  return { taxablePaise, taxPaise, ratePercent: rate, parts, interState };
};

/**
 * The journal lines that move tax out of a sale's revenue.
 *
 * Deliberately NOT a change to `saleEntryLines`. The money legs of a bill are tested and shipped
 * (Phase 3); GST moves a slice of the SALES credit into the tax accounts and touches nothing else,
 * so with prices inclusive the bill's total, its payment legs and its cost legs are all exactly
 * what they were before GST was switched on.
 *
 *     credit SALES            taxable value       (instead of the whole revenue)
 *     credit CGST_PAYABLE     half the tax
 *     credit SGST_PAYABLE     the other half
 */
const saleTaxLines = ({ revenueAmount, ratePercent, pricesIncludeTax = true, interState = false } = {}) => {
  const split = splitTax({ totalAmount: revenueAmount, ratePercent, pricesIncludeTax, interState });
  if (split.error) return { error: split.error };
  if (split.taxPaise === 0) return { lines: [], split };
  const accounts = GST_ACCOUNTS.OUTPUT;
  const lines = Object.entries(split.parts)
    .filter(([, paise]) => paise > 0)
    .map(([kind, paise]) => ({ account: accounts[kind], debit_paise: 0, credit_paise: paise }));
  // The slice that comes OFF revenue, so the caller can reduce its SALES credit by exactly this.
  return { lines, split, revenueReductionPaise: split.taxPaise };
};

/** The same, for tax paid on a purchase, which the shop can set against what it owes. */
const purchaseTaxLines = ({ costAmount, ratePercent, pricesIncludeTax = true, interState = false } = {}) => {
  const split = splitTax({ totalAmount: costAmount, ratePercent, pricesIncludeTax, interState });
  if (split.error) return { error: split.error };
  if (split.taxPaise === 0) return { lines: [], split };
  const accounts = GST_ACCOUNTS.INPUT;
  const lines = Object.entries(split.parts)
    .filter(([, paise]) => paise > 0)
    .map(([kind, paise]) => ({ account: accounts[kind], debit_paise: paise, credit_paise: 0 }));
  return { lines, split, costReductionPaise: split.taxPaise };
};

/* ----------------------------------------------------------------------------------------------
 * The rates themselves.
 * ------------------------------------------------------------------------------------------- */

const RATES_SQL = `
  SELECT r.id,
         r.hsn_code,
         r.description,
         r.rate_percent,
         r.effective_from::text AS effective_from,
         r.effective_to::text AS effective_to,
         r.confirmed_by_professional,
         r.confirmation_note,
         r.active,
         creator.full_name AS created_by_name,
         COALESCE(used.products, 0) AS product_count
  FROM gst_rates r
  LEFT JOIN users creator ON creator.id = r.created_by
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS products FROM products p WHERE p.hsn_code = r.hsn_code
  ) used ON TRUE
  WHERE r.company_id IS NOT DISTINCT FROM $1
  ORDER BY r.hsn_code, r.effective_from DESC`;

const listRates = async (client, { companyId = null } = {}) => {
  const result = await client.query(RATES_SQL, [companyId ?? null]);
  return result.rows.map((row) => ({
    id: row.id,
    hsnCode: row.hsn_code,
    description: row.description || null,
    ratePercent: Number(row.rate_percent),
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to || null,
    confirmed: row.confirmed_by_professional === true,
    confirmationNote: row.confirmation_note || null,
    active: row.active !== false,
    createdByName: row.created_by_name || null,
    productCount: Number(row.product_count || 0),
  }));
};

/** The rate in force for an HSN code on a date, or null. Never a default, and never zero by guess. */
const rateFor = async (client, { hsnCode, asAt, companyId = null } = {}) => {
  if (!trimmed(hsnCode)) return null;
  const result = await client.query(
    `SELECT rate_percent, confirmed_by_professional
     FROM gst_rates
     WHERE company_id IS NOT DISTINCT FROM $1
       AND hsn_code = $2
       AND active IS DISTINCT FROM FALSE
       AND effective_from <= $3::date
       AND (effective_to IS NULL OR effective_to >= $3::date)
     ORDER BY effective_from DESC
     LIMIT 1`,
    [companyId ?? null, trimmed(hsnCode), asAt]
  );
  const row = result.rows[0];
  if (!row) return null;
  return { ratePercent: Number(row.rate_percent), confirmed: row.confirmed_by_professional === true };
};

const saveRate = async (client, {
  hsnCode, description = null, ratePercent, effectiveFrom, confirmed = false, confirmationNote = null,
  companyId = null, userId = null,
} = {}) => {
  if (!trimmed(hsnCode)) return { error: { code: GST_CODES.INVALID, message: "Enter the HSN code this rate is for." } };
  const rate = rateOrNull(ratePercent);
  if (rate === null) {
    return { error: { code: GST_CODES.INVALID, message: "Enter the rate as a per cent, between 0 and 100. Enter 0 if it is nil-rated." } };
  }
  if (!trimmed(effectiveFrom)) {
    return { error: { code: GST_CODES.INVALID, message: "Say from which date this rate applies." } };
  }
  const inserted = await client.query(
    `INSERT INTO gst_rates (hsn_code, description, rate_percent, effective_from, confirmed_by_professional, confirmation_note, company_id, created_by)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)
     ON CONFLICT ((COALESCE(company_id, 0)), hsn_code, effective_from) DO UPDATE SET
       description = EXCLUDED.description,
       rate_percent = EXCLUDED.rate_percent,
       confirmed_by_professional = EXCLUDED.confirmed_by_professional,
       confirmation_note = EXCLUDED.confirmation_note,
       active = TRUE
     RETURNING id, hsn_code, rate_percent, effective_from::text AS effective_from, confirmed_by_professional`,
    [
      trimmed(hsnCode), trimmed(description) || null, rate, effectiveFrom,
      confirmed === true, trimmed(confirmationNote) || null, companyId ?? null, userId ?? null,
    ]
  );
  return { rate: inserted.rows[0] };
};

const retireRate = async (client, { rateId, companyId = null } = {}) => {
  const result = await client.query(
    `UPDATE gst_rates SET active = FALSE
     WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2
     RETURNING id, hsn_code`,
    [rateId, companyId ?? null]
  );
  if (!result.rows[0]) return { error: { code: GST_CODES.NOT_FOUND, message: "That rate was not found." } };
  return { rate: result.rows[0] };
};

/* ----------------------------------------------------------------------------------------------
 * The summary a return is read off.
 * ------------------------------------------------------------------------------------------- */

/**
 * What the books hold in each tax account over a window.
 *
 * Read from the ledger, never summed a second time over bills: the account IS the figure, and a
 * second sum would drift from it the first time a bill was edited. `je.status` is not filtered --
 * the PR #119 rule: a reversal pair nets to nothing, and leaving the original out leaves its
 * reversal standing alone and takes the money off twice.
 */
const GST_SUMMARY_SQL = `
  SELECT la.system_key,
         COALESCE(SUM(jel.credit_paise), 0) AS credit_paise,
         COALESCE(SUM(jel.debit_paise), 0) AS debit_paise
  FROM journal_entry_lines jel
  JOIN journal_entries je ON je.id = jel.entry_id
  JOIN ledger_accounts la ON la.id = jel.ledger_account_id
  WHERE la.system_key = ANY($1::text[])
    AND je.transaction_date BETWEEN $2::date AND $3::date
    AND ($4::integer IS NULL OR je.branch_id = $4::integer)
    AND je.company_id IS NOT DISTINCT FROM $5
  GROUP BY la.system_key`;

/** Products with no HSN code: named and counted, never quietly treated as nil-rated. */
const UNSET_PRODUCTS_SQL = `
  SELECT COUNT(*)::int AS unset_count,
         COALESCE(ARRAY_AGG(product_name ORDER BY product_name) FILTER (WHERE product_name IS NOT NULL), '{}') AS names
  FROM (
    SELECT product_name FROM products
    WHERE (hsn_code IS NULL OR hsn_code = '')
      AND COALESCE(active, TRUE) IS DISTINCT FROM FALSE
    ORDER BY product_name
    LIMIT 25
  ) p`;

const gstSummary = async (client, { dateFrom, dateTo, branchId = null, companyId = null } = {}) => {
  const keys = [...Object.values(GST_ACCOUNTS.OUTPUT), ...Object.values(GST_ACCOUNTS.INPUT)];
  const result = await client.query(GST_SUMMARY_SQL, [keys, dateFrom, dateTo, branchId, companyId ?? null]);
  const byKey = new Map(result.rows.map((row) => [row.system_key, row]));
  const net = (key, side) => {
    const row = byKey.get(key);
    if (!row) return 0;
    // A payable grows on the credit side, an input credit on the debit side.
    return side === "OUTPUT"
      ? toRupees(Number(row.credit_paise) - Number(row.debit_paise))
      : toRupees(Number(row.debit_paise) - Number(row.credit_paise));
  };
  const output = {
    CGST: net("CGST_PAYABLE", "OUTPUT"),
    SGST: net("SGST_PAYABLE", "OUTPUT"),
    IGST: net("IGST_PAYABLE", "OUTPUT"),
  };
  const input = {
    CGST: net("CGST_INPUT", "INPUT"),
    SGST: net("SGST_INPUT", "INPUT"),
    IGST: net("IGST_INPUT", "INPUT"),
  };
  const outputTotal = round2(output.CGST + output.SGST + output.IGST);
  const inputTotal = round2(input.CGST + input.SGST + input.IGST);
  return {
    dateFrom,
    dateTo,
    output,
    input,
    outputTotal,
    inputTotal,
    // What would be paid if the two were simply set against each other. A real return sets each
    // kind off in an order the law prescribes, which is one of the things a CA has to confirm --
    // so this figure is named as an indication, not as a return.
    netPayable: round2(outputTotal - inputTotal),
  };
};

/** Everything the GST screen needs: the rates, the summary, and what is not ready. */
const gstReadiness = async (client, { companyId = null, settings = null } = {}) => {
  const rates = await listRates(client, { companyId });
  let unsetCount = 0;
  let unsetNames = [];
  try {
    const unset = await client.query(UNSET_PRODUCTS_SQL);
    unsetCount = Number(unset.rows[0]?.unset_count || 0);
    unsetNames = Array.isArray(unset.rows[0]?.names) ? unset.rows[0].names : [];
  } catch {
    // A shop whose products table predates the HSN column: say nothing rather than claim zero,
    // which would read as "every product has a rate".
    unsetCount = null;
    unsetNames = [];
  }
  const unconfirmed = rates.filter((rate) => rate.active && !rate.confirmed);
  return {
    rates,
    unsetProductCount: unsetCount,
    unsetProductNames: unsetNames,
    unconfirmedRateCount: unconfirmed.length,
    reviewedByProfessional: settings?.gst_reviewed_by_professional === true,
    reviewNote: settings?.gst_review_note || null,
    pricesIncludeTax: settings?.gst_prices_include_tax !== false,
    gstEnabled: settings?.gst_enabled === true,
    // Everything that stands between the shop and switching this on. The screen reads this list;
    // it does not make its own.
    blockers: [
      ...(settings?.gst_reviewed_by_professional === true
        ? []
        : ["A tax professional has not yet been recorded as having checked this setup."]),
      ...(rates.filter((rate) => rate.active).length === 0 ? ["No GST rate has been entered."] : []),
      ...(unconfirmed.length > 0 ? [`${unconfirmed.length} rate(s) have not been confirmed by a professional.`] : []),
      ...(unsetCount === null
        ? ["Whether every product has an HSN code could not be read."]
        : unsetCount > 0 ? [`${unsetCount} product(s) have no HSN code, so no rate can be worked out for them.`] : []),
    ],
  };
};

module.exports = {
  GST_ACCOUNTS,
  GST_CODES,
  gstReadiness,
  gstSummary,
  listRates,
  purchaseTaxLines,
  rateFor,
  retireRate,
  saleTaxLines,
  saveRate,
  splitTax,
};
