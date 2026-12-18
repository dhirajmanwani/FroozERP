"use strict";

/*
 * The shop's own equipment, and what it loses in value each month.
 *
 * A juicer, a chiller, a weighing scale and the shop fittings are not stock and not an expense.
 * Entered as an expense, buying one wipes out a month's profit for a thing the shop still owns;
 * entered nowhere, the balance sheet is smaller than the shop. So the cost goes onto the balance
 * sheet and a share of it is written off each month.
 *
 * The arithmetic, straight line:
 *
 *     monthly charge  =  (cost - salvage) / useful life in months
 *
 * and the last charge is whatever is left, so rounding never leaves a few paise clinging to an
 * asset for ever, and nothing is ever written off below what the owner said it will still be worth.
 *
 * One thing worth knowing before reading on: **`journal_entry_lines` carries no asset column.** It
 * never has. So what has been written off ONE asset is read from `depreciation_charges`, never from
 * the ACCUMULATED_DEPRECIATION account, which holds every asset's together. The two must agree to
 * the paisa, and `fixedAssets.test.js` checks that they do.
 */

const ASSET_CODES = Object.freeze({
  NOT_FOUND: "FIXED_ASSET_NOT_FOUND",
  INVALID: "FIXED_ASSET_INVALID_REQUEST",
  ALREADY_DISPOSED: "FIXED_ASSET_ALREADY_DISPOSED",
  CANCELLED: "FIXED_ASSET_CANCELLED",
  DEPRECIATED: "FIXED_ASSET_ALREADY_DEPRECIATED",
  NOTHING_TO_CHARGE: "FIXED_ASSET_NOTHING_TO_CHARGE",
  BEFORE_PURCHASE: "FIXED_ASSET_MONTH_BEFORE_PURCHASE",
  REASON_REQUIRED: "FIXED_ASSET_REASON_REQUIRED",
});

const ASSET_STATUS = Object.freeze({ ACTIVE: "ACTIVE", DISPOSED: "DISPOSED", CANCELLED: "CANCELLED" });

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** A number, or null when there isn't one. `Number(null)` is 0, so absence is checked first. */
const amountOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const trimmed = (value) => String(value === null || value === undefined ? "" : value).trim();

/** The month a date belongs to, as the ledger writes it. */
const periodCodeOf = (dateKey) => String(dateKey || "").slice(0, 7);

/** How many whole months from one month to another, both as "YYYY-MM". Negative when backwards. */
const monthsBetween = (fromCode, toCode) => {
  const [fy, fm] = String(fromCode || "").split("-").map(Number);
  const [ty, tm] = String(toCode || "").split("-").map(Number);
  if (![fy, fm, ty, tm].every(Number.isFinite)) return null;
  return (ty - fy) * 12 + (tm - fm);
};

/**
 * What one month's depreciation on one asset comes to.
 *
 * `monthsAlreadyCharged` is a count, not a guess: it comes from `depreciation_charges`. The last
 * month's charge is whatever is left of the depreciable amount, so rounding cannot strand a few
 * paise on an asset for the rest of its life, and the total written off never passes cost less
 * salvage.
 */
const monthlyCharge = ({ costAmount, salvageValue = 0, usefulLifeMonths, alreadyChargedAmount = 0, monthsAlreadyCharged = 0 }) => {
  const cost = amountOrNull(costAmount);
  const salvage = amountOrNull(salvageValue) ?? 0;
  const months = Number(usefulLifeMonths);
  const already = amountOrNull(alreadyChargedAmount) ?? 0;
  if (cost === null || cost <= 0) return { error: "The equipment's cost is needed." };
  if (salvage < 0 || salvage > cost) return { error: "What it will still be worth cannot be more than it cost." };
  if (!Number.isFinite(months) || months <= 0) return { error: "Say how many months the equipment will last." };
  const depreciable = round2(cost - salvage);
  const remaining = round2(depreciable - already);
  if (remaining <= 0) return { amount: 0, remaining: 0, fullyCharged: true };
  const even = round2(depreciable / months);
  // The LAST scheduled month takes whatever is left, rather than the even figure.
  //
  // 9000 over 7 months is 1285.714…, which rounds to 1285.71 and leaves 3 paise after seven
  // charges. Charging the even figure every month would then need an eighth month for those 3
  // paise, and a line reading "₹0.03" on a P&L is a line somebody has to come and ask about.
  const isLastScheduledMonth = Number(monthsAlreadyCharged || 0) + 1 >= months;
  const amount = isLastScheduledMonth ? remaining : Math.min(even, remaining);
  return { amount: round2(amount), remaining: round2(remaining - amount), fullyCharged: round2(remaining - amount) <= 0 };
};

/**
 * Every asset, with what has been written off it so far.
 *
 * The written-off figure is summed from this asset's own charges, because the ledger cannot say
 * which asset a line in ACCUMULATED_DEPRECIATION belongs to.
 */
/*
 * Every column of `fixed_assets`, with the dates cast to text.
 *
 * The rule this track learned the hard way (PR #125): a DATE must never cross the driver boundary
 * as a `Date`. `pg` builds one at LOCAL midnight, and the ledger reads a date as the string
 * "YYYY-MM-DD" -- so a bare `RETURNING *` hands the posting engine an object it refuses, and on
 * another machine would hand it the wrong day.
 */
const ASSET_COLUMNS = `
  a.id, a.asset_name, a.asset_category, a.purchase_date::text AS purchase_date,
  a.cost_amount, a.salvage_value, a.useful_life_months, a.depreciation_method,
  a.payment_mode, a.supplier_name, a.remarks, a.company_id, a.branch_id,
  a.operational_location_id, a.asset_status, a.disposal_date::text AS disposal_date,
  a.disposal_amount, a.disposal_note, a.disposed_by, a.cancelled_by, a.cancelled_at,
  a.cancellation_reason, a.created_by, a.created_at`;

const ASSETS_SQL = `
  SELECT a.id,
         a.asset_name,
         a.asset_category,
         a.purchase_date::text AS purchase_date,
         a.cost_amount,
         a.salvage_value,
         a.useful_life_months,
         a.depreciation_method,
         a.payment_mode,
         a.supplier_name,
         a.remarks,
         a.asset_status,
         a.disposal_date::text AS disposal_date,
         a.disposal_amount,
         a.disposal_note,
         a.cancellation_reason,
         a.branch_id,
         creator.full_name AS created_by_name,
         COALESCE(charged.total, 0) AS accumulated_amount,
         COALESCE(charged.months, 0) AS months_charged,
         charged.last_period
  FROM fixed_assets a
  LEFT JOIN users creator ON creator.id = a.created_by
  LEFT JOIN LATERAL (
    SELECT SUM(charge_amount) AS total, COUNT(*) AS months, MAX(period_code) AS last_period
    FROM depreciation_charges WHERE asset_id = a.id
  ) charged ON TRUE
  WHERE a.company_id IS NOT DISTINCT FROM $1
    AND ($2::integer IS NULL OR a.branch_id = $2::integer)
  ORDER BY a.purchase_date DESC, a.id DESC`;

const shapeAsset = (row) => {
  const cost = Number(row.cost_amount || 0);
  const salvage = Number(row.salvage_value || 0);
  const accumulated = Number(row.accumulated_amount || 0);
  return {
    id: row.id,
    assetName: row.asset_name,
    assetCategory: row.asset_category || null,
    purchaseDate: row.purchase_date,
    costAmount: round2(cost),
    salvageValue: round2(salvage),
    usefulLifeMonths: Number(row.useful_life_months || 0),
    depreciationMethod: row.depreciation_method,
    paymentMode: row.payment_mode || null,
    supplierName: row.supplier_name || null,
    remarks: row.remarks || null,
    status: String(row.asset_status || ASSET_STATUS.ACTIVE).toUpperCase(),
    disposalDate: row.disposal_date || null,
    disposalAmount: amountOrNull(row.disposal_amount),
    disposalNote: row.disposal_note || null,
    cancellationReason: row.cancellation_reason || null,
    branchId: row.branch_id ?? null,
    createdByName: row.created_by_name || null,
    accumulatedAmount: round2(accumulated),
    // What is left of it in the books. Never below salvage, because nothing is charged past that.
    bookValue: round2(cost - accumulated),
    monthsCharged: Number(row.months_charged || 0),
    lastChargedPeriod: row.last_period || null,
    fullyCharged: round2(cost - salvage - accumulated) <= 0,
  };
};

const listAssets = async (client, { companyId = null, branchId = null } = {}) => {
  const result = await client.query(ASSETS_SQL, [companyId ?? null, branchId ?? null]);
  return result.rows.map(shapeAsset);
};

const readAsset = async (client, { assetId, companyId = null, forUpdate = false } = {}) => {
  const result = await client.query(
    `SELECT ${ASSET_COLUMNS},
            COALESCE((SELECT SUM(charge_amount) FROM depreciation_charges WHERE asset_id = a.id), 0) AS accumulated_amount
     FROM fixed_assets a
     WHERE a.id = $1 AND a.company_id IS NOT DISTINCT FROM $2
     ${forUpdate ? "FOR UPDATE OF a" : ""}`,
    [assetId, companyId ?? null]
  );
  return result.rows[0] || null;
};

/** The totals the screen shows: what the equipment cost, what is written off, what is left. */
const assetTotals = (assets = []) => {
  const live = assets.filter((asset) => asset.status === ASSET_STATUS.ACTIVE);
  return {
    assets: live.length,
    costTotal: round2(live.reduce((sum, asset) => sum + asset.costAmount, 0)),
    accumulatedTotal: round2(live.reduce((sum, asset) => sum + asset.accumulatedAmount, 0)),
    bookValueTotal: round2(live.reduce((sum, asset) => sum + asset.bookValue, 0)),
    disposed: assets.filter((asset) => asset.status === ASSET_STATUS.DISPOSED).length,
  };
};

/** Save a piece of equipment. The row only; the posting is the caller's, through the one door. */
const createAsset = async (client, {
  assetName, assetCategory = null, purchaseDate, costAmount, salvageValue = 0, usefulLifeMonths,
  paymentMode = "CASH", supplierName = null, remarks = null,
  companyId = null, branchId = null, operationalLocationId = null, userId = null,
} = {}) => {
  if (!trimmed(assetName)) return { error: { code: ASSET_CODES.INVALID, message: "Say what the equipment is." } };
  const cost = amountOrNull(costAmount);
  if (cost === null || cost <= 0) return { error: { code: ASSET_CODES.INVALID, message: "Enter what the equipment cost." } };
  const salvage = amountOrNull(salvageValue) ?? 0;
  if (salvage < 0 || salvage > cost) {
    return { error: { code: ASSET_CODES.INVALID, message: "What it will still be worth cannot be more than it cost." } };
  }
  const months = Number(usefulLifeMonths);
  if (!Number.isFinite(months) || months <= 0 || months > 1200) {
    return { error: { code: ASSET_CODES.INVALID, message: "Say how many months the equipment will last." } };
  }
  if (!trimmed(purchaseDate)) {
    return { error: { code: ASSET_CODES.INVALID, message: "Say when the equipment was bought." } };
  }
  const inserted = await client.query(
    `INSERT INTO fixed_assets (
       asset_name, asset_category, purchase_date, cost_amount, salvage_value, useful_life_months,
       payment_mode, supplier_name, remarks, company_id, branch_id, operational_location_id, created_by
     )
     VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      trimmed(assetName), trimmed(assetCategory) || null, purchaseDate, round2(cost), round2(salvage),
      Math.round(months), trimmed(paymentMode).toUpperCase() || "CASH", trimmed(supplierName) || null,
      trimmed(remarks) || null, companyId ?? null, branchId ?? null, operationalLocationId ?? null, userId ?? null,
    ]
  );
  // Read back through the cast columns rather than RETURNING *, so no date leaves here as a `Date`.
  return { asset: await readAsset(client, { assetId: inserted.rows[0].id, companyId }) };
};

/**
 * What a month's run would charge, per asset, before anything is written.
 *
 * Asked for separately so the screen can show the figures and the person can see them before
 * pressing anything. An asset bought after the month, already fully written off, disposed of or
 * cancelled appears with a reason and no amount -- never silently missing, because a person looking
 * for their chiller in the list needs to be told why it is not there.
 */
const previewDepreciation = async (client, { periodCode, companyId = null, branchId = null } = {}) => {
  const assets = await listAssets(client, { companyId, branchId });
  const charged = await client.query(
    "SELECT asset_id FROM depreciation_charges WHERE period_code = $1 AND company_id IS NOT DISTINCT FROM $2",
    [periodCode, companyId ?? null]
  );
  const alreadyThisMonth = new Set(charged.rows.map((row) => row.asset_id));
  const rows = assets.map((asset) => {
    const skip = (reason) => ({ assetId: asset.id, assetName: asset.assetName, amount: 0, skipped: true, reason });
    if (asset.status === ASSET_STATUS.CANCELLED) return skip("This entry was cancelled.");
    if (asset.status === ASSET_STATUS.DISPOSED) return skip("Sold or scrapped, so it is off the books.");
    if (alreadyThisMonth.has(asset.id)) return skip(`${periodCode} has already been charged on this.`);
    if (monthsBetween(periodCodeOf(asset.purchaseDate), periodCode) < 0) {
      return skip(`Bought in ${periodCodeOf(asset.purchaseDate)}, after this month.`);
    }
    const charge = monthlyCharge({
      costAmount: asset.costAmount,
      salvageValue: asset.salvageValue,
      usefulLifeMonths: asset.usefulLifeMonths,
      alreadyChargedAmount: asset.accumulatedAmount,
      monthsAlreadyCharged: asset.monthsCharged,
    });
    if (charge.error) return skip(charge.error);
    if (!(charge.amount > 0)) return skip("Fully written off already.");
    return {
      assetId: asset.id,
      assetName: asset.assetName,
      amount: charge.amount,
      skipped: false,
      reason: "",
      bookValueAfter: round2(asset.bookValue - charge.amount),
      lastCharge: charge.fullyCharged,
    };
  });
  return {
    periodCode,
    rows,
    chargeTotal: round2(rows.filter((row) => !row.skipped).reduce((sum, row) => sum + row.amount, 0)),
    chargeCount: rows.filter((row) => !row.skipped).length,
    skippedCount: rows.filter((row) => row.skipped).length,
  };
};

/**
 * Write one asset's charge for one month.
 *
 * Returns `{ charge }`, or `{ replayed: true }` when that asset already has a charge for that
 * month -- which is the right answer to a run pressed twice, not a failure. The unique index is
 * what makes that true; this is only the polite version of it.
 */
const chargeDepreciation = async (client, { assetId, periodCode, chargeDate, companyId = null, branchId = null, userId = null } = {}) => {
  const asset = await readAsset(client, { assetId, companyId, forUpdate: true });
  if (!asset) return { error: { code: ASSET_CODES.NOT_FOUND, message: "That equipment was not found." } };
  const status = String(asset.asset_status || "").toUpperCase();
  if (status === ASSET_STATUS.CANCELLED) {
    return { error: { code: ASSET_CODES.CANCELLED, message: `${asset.asset_name} was cancelled, so nothing is written off it.` } };
  }
  if (status === ASSET_STATUS.DISPOSED) {
    return { error: { code: ASSET_CODES.ALREADY_DISPOSED, message: `${asset.asset_name} has been sold or scrapped.` } };
  }
  if (monthsBetween(periodCodeOf(asset.purchase_date), periodCode) < 0) {
    return {
      error: {
        code: ASSET_CODES.BEFORE_PURCHASE,
        message: `${asset.asset_name} was bought after ${periodCode}. Nothing is written off a month the shop did not own it.`,
      },
    };
  }
  const existing = await client.query(
    "SELECT id FROM depreciation_charges WHERE asset_id = $1 AND period_code = $2",
    [assetId, periodCode]
  );
  if (existing.rows[0]) return { replayed: true, chargeId: existing.rows[0].id };

  const chargedSoFar = await client.query(
    "SELECT COUNT(*)::int AS n FROM depreciation_charges WHERE asset_id = $1",
    [assetId]
  );
  const charge = monthlyCharge({
    costAmount: asset.cost_amount,
    salvageValue: asset.salvage_value,
    usefulLifeMonths: asset.useful_life_months,
    alreadyChargedAmount: asset.accumulated_amount,
    monthsAlreadyCharged: Number(chargedSoFar.rows[0]?.n || 0),
  });
  if (charge.error) return { error: { code: ASSET_CODES.INVALID, message: charge.error } };
  if (!(charge.amount > 0)) {
    return {
      error: {
        code: ASSET_CODES.NOTHING_TO_CHARGE,
        message: `${asset.asset_name} is fully written off. Nothing more comes off it.`,
      },
    };
  }
  const inserted = await client.query(
    `INSERT INTO depreciation_charges (asset_id, period_code, charge_date, charge_amount, company_id, branch_id, created_by)
     VALUES ($1, $2, $3::date, $4, $5, $6, $7)
     RETURNING *`,
    [assetId, periodCode, chargeDate, charge.amount, companyId ?? null, branchId ?? asset.branch_id ?? null, userId ?? null]
  );
  return { charge: inserted.rows[0], asset, lastCharge: charge.fullyCharged };
};

/** Link the charge to the entry that posted it, so the row can show its voucher. */
const linkChargeEntry = async (client, { chargeId, entryId }) => {
  await client.query("UPDATE depreciation_charges SET journal_entry_id = $2 WHERE id = $1", [chargeId, entryId]);
};

/**
 * Sell or scrap a piece of equipment.
 *
 * `disposalAmount` may be zero -- scrapping is a real answer -- but it is never read as zero when
 * nobody typed it, because "sold for nothing" and "nobody said what it sold for" are different
 * facts and only one of them belongs in the books.
 */
const disposeAsset = async (client, { assetId, disposalDate, disposalAmount, paymentMode = "CASH", note = null, companyId = null, userId = null } = {}) => {
  const asset = await readAsset(client, { assetId, companyId, forUpdate: true });
  if (!asset) return { error: { code: ASSET_CODES.NOT_FOUND, message: "That equipment was not found." } };
  const status = String(asset.asset_status || "").toUpperCase();
  if (status === ASSET_STATUS.DISPOSED) {
    return { error: { code: ASSET_CODES.ALREADY_DISPOSED, message: `${asset.asset_name} has already been taken off the books.` } };
  }
  if (status === ASSET_STATUS.CANCELLED) {
    return { error: { code: ASSET_CODES.CANCELLED, message: `${asset.asset_name} was cancelled, so there is nothing to sell.` } };
  }
  const proceeds = amountOrNull(disposalAmount);
  if (proceeds === null) {
    return {
      error: {
        code: ASSET_CODES.INVALID,
        message: "Say what the equipment sold for. Enter 0 if it was scrapped for nothing.",
      },
    };
  }
  if (proceeds < 0) return { error: { code: ASSET_CODES.INVALID, message: "What it sold for cannot be less than nothing." } };
  if (!trimmed(disposalDate)) return { error: { code: ASSET_CODES.INVALID, message: "Say when it left the shop." } };

  await client.query(
    `UPDATE fixed_assets
     SET asset_status = 'DISPOSED', disposal_date = $2::date, disposal_amount = $3,
         disposal_note = $4, disposed_by = $5
     WHERE id = $1`,
    [assetId, disposalDate, round2(proceeds), trimmed(note) || null, userId ?? null]
  );
  const updated = { rows: [await readAsset(client, { assetId, companyId })] };
  const accumulated = round2(Number(asset.accumulated_amount || 0));
  const bookValue = round2(Number(asset.cost_amount || 0) - accumulated);
  return {
    asset: { ...updated.rows[0], disposal_payment_mode: trimmed(paymentMode).toUpperCase() || "CASH" },
    accumulatedAmount: accumulated,
    bookValue,
    // Named here as well as in the posting map, because the screen says it in words and the two
    // must not be able to disagree.
    result: round2(proceeds - bookValue),
  };
};

/**
 * Cancel an entry that should never have been made.
 *
 * Refused once anything has been written off it: a month's depreciation has been posted, read on a
 * P&L and perhaps signed off, and quietly unpicking that is the restating this engine exists to
 * end. The way out is a correction (spec section 31), not a cancellation.
 */
const cancelAsset = async (client, { assetId, reason, companyId = null, userId = null } = {}) => {
  if (!trimmed(reason)) return { error: { code: ASSET_CODES.REASON_REQUIRED, message: "Say why this entry is being cancelled." } };
  const asset = await readAsset(client, { assetId, companyId, forUpdate: true });
  if (!asset) return { error: { code: ASSET_CODES.NOT_FOUND, message: "That equipment was not found." } };
  const status = String(asset.asset_status || "").toUpperCase();
  if (status === ASSET_STATUS.CANCELLED) {
    return { error: { code: ASSET_CODES.CANCELLED, message: "That entry is already cancelled." } };
  }
  if (status === ASSET_STATUS.DISPOSED) {
    return { error: { code: ASSET_CODES.ALREADY_DISPOSED, message: `${asset.asset_name} has been sold or scrapped; it cannot be cancelled now.` } };
  }
  const charged = await client.query("SELECT COUNT(*)::int AS n FROM depreciation_charges WHERE asset_id = $1", [assetId]);
  if (Number(charged.rows[0]?.n || 0) > 0) {
    return {
      error: {
        code: ASSET_CODES.DEPRECIATED,
        message: `${asset.asset_name} has already been written off for ${charged.rows[0].n} month(s), and those months may be closed. Correct the entries instead of cancelling the equipment.`,
      },
    };
  }
  await client.query(
    `UPDATE fixed_assets
     SET asset_status = 'CANCELLED', cancelled_by = $2, cancelled_at = CURRENT_TIMESTAMP, cancellation_reason = $3
     WHERE id = $1`,
    [assetId, userId ?? null, trimmed(reason)]
  );
  return { asset: await readAsset(client, { assetId, companyId }) };
};

/** Every charge, newest first, for the register under the list. */
const listCharges = async (client, { companyId = null, limit = 60 } = {}) => {
  const result = await client.query(
    `SELECT c.id, c.asset_id, c.period_code, c.charge_date::text AS charge_date, c.charge_amount,
            c.journal_entry_id, a.asset_name, je.voucher_no
     FROM depreciation_charges c
     JOIN fixed_assets a ON a.id = c.asset_id
     LEFT JOIN journal_entries je ON je.id = c.journal_entry_id
     WHERE c.company_id IS NOT DISTINCT FROM $1
     ORDER BY c.period_code DESC, c.id DESC
     LIMIT $2`,
    [companyId ?? null, Math.min(Math.max(Number(limit) || 60, 1), 300)]
  );
  return result.rows.map((row) => ({
    id: row.id,
    assetId: row.asset_id,
    assetName: row.asset_name,
    periodCode: row.period_code,
    chargeDate: row.charge_date,
    chargeAmount: round2(Number(row.charge_amount || 0)),
    voucherNo: row.voucher_no || null,
  }));
};

module.exports = {
  ASSET_CODES,
  ASSET_STATUS,
  assetTotals,
  cancelAsset,
  chargeDepreciation,
  createAsset,
  disposeAsset,
  linkChargeEntry,
  listAssets,
  listCharges,
  monthlyCharge,
  monthsBetween,
  periodCodeOf,
  previewDepreciation,
  readAsset,
};
