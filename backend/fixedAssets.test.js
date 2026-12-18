"use strict";

/**
 * The shop's own equipment and what it loses each month, proved against the real migrations in
 * PGlite.
 *
 * What these tests are guarding:
 *
 * - the cost goes onto the balance sheet, not into a month's expenses
 * - depreciation never touches FIXED_ASSETS itself, so cost and written-off stay readable apart
 * - nothing is written off below what the owner said it will still be worth, and the last month
 *   takes what is left so rounding strands nothing
 * - a month already charged is never charged twice, whatever presses the run
 * - what has been written off ONE asset (from `depreciation_charges`) agrees to the paisa with the
 *   ACCUMULATED_DEPRECIATION account, which holds every asset's together
 * - selling names the gain or the loss rather than posting only the money received
 * - a piece of equipment that has been written off cannot be cancelled away
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  ASSET_CODES,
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
  previewDepreciation,
} = require("./fixedAssets");
const {
  postDepreciationEntry,
  postFixedAssetDisposalEntry,
  postFixedAssetEntry,
  reverseFixedAssetEntry,
} = require("./ledgerDocumentPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "044_payment_settlements.sql",
  "045_bank_reconciliation.sql",
  "046_period_lock_and_corrections.sql",
  "047_fixed_assets.sql",
];
const MIGRATION_SQL = MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(120));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120), full_name VARCHAR(160));
  INSERT INTO companies (id, company_name) VALUES (1, 'THE PEP');
  INSERT INTO branches (id, company_id, branch_name) VALUES (1, 1, 'Main shop');
  INSERT INTO users (id, username, full_name) VALUES (1, 'owner', 'Owner');
`;

const COMPANY = 1;
const BRANCH = 1;

const withShop = async (run) => {
  const db = new PGlite();
  try {
    await db.exec(SUPPORTING_SCHEMA);
    await db.exec(MIGRATION_SQL);
    await db.exec(`
      INSERT INTO accounting_settings (company_id, posting_enabled) VALUES (1, TRUE)
      ON CONFLICT (company_id) DO UPDATE SET posting_enabled = TRUE;
    `);
    return await run(db);
  } finally {
    await db.close();
  }
};

const inTransaction = async (db, run) => {
  await db.exec("BEGIN");
  try {
    const result = await run();
    await db.exec("COMMIT");
    return result;
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
};

const context = (transactionDate) => ({ companyId: COMPANY, branchId: BRANCH, transactionDate, createdBy: 1 });

/** What one account's balance is, in rupees. `je.status` is never filtered (the PR #119 rule). */
const balanceOf = async (db, systemKey) => {
  const result = await db.query(
    `SELECT COALESCE(SUM(jel.debit_paise - jel.credit_paise), 0) AS net
     FROM journal_entry_lines jel
     JOIN ledger_accounts la ON la.id = jel.ledger_account_id
     WHERE la.system_key = $1`,
    [systemKey]
  );
  return Number(result.rows[0].net) / 100;
};

/** Buy a chiller and post it. */
const buyChiller = (db, overrides = {}) =>
  inTransaction(db, async () => {
    const created = await createAsset(db, {
      assetName: "Cold room chiller",
      assetCategory: "Equipment",
      purchaseDate: "2026-08-10",
      costAmount: 120000,
      salvageValue: 12000,
      usefulLifeMonths: 36,
      paymentMode: "BANK_TRANSFER",
      companyId: COMPANY,
      branchId: BRANCH,
      userId: 1,
      ...overrides,
    });
    if (created.error) throw new Error(created.error.message);
    const posted = await postFixedAssetEntry(db, { asset: created.asset, context: context(created.asset.purchase_date) });
    if (posted.error) throw new Error(posted.error);
    return created.asset;
  });

test("buying equipment puts its cost on the balance sheet, not into a month's expenses", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db);
    assert.equal(Number(asset.cost_amount), 120000);

    assert.equal(await balanceOf(db, "FIXED_ASSETS"), 120000);
    assert.equal(await balanceOf(db, "BANK"), -120000, "paid out of the bank");
    assert.equal(await balanceOf(db, "GENERAL_EXPENSES"), 0, "a juicer is not an expense");
    assert.equal(await balanceOf(db, "DEPRECIATION_EXPENSE"), 0, "nothing is written off on the day it is bought");

    const assets = await listAssets(db, { companyId: COMPANY });
    assert.equal(assets[0].bookValue, 120000);
    assert.equal(assets[0].accumulatedAmount, 0);
    assert.equal(assets[0].monthsCharged, 0);
    const totals = assetTotals(assets);
    assert.deepEqual(
      [totals.assets, totals.costTotal, totals.accumulatedTotal, totals.bookValueTotal],
      [1, 120000, 0, 120000],
    );
  });
});

test("an unpaid purchase sits with the supplier, and an unknown way of paying is refused", async () => {
  await withShop(async (db) => {
    await buyChiller(db, { paymentMode: "CREDIT", supplierName: "Cold Chain Co" });
    assert.equal(await balanceOf(db, "SUPPLIER_PAYABLE"), -120000, "owed, not paid");
    assert.equal(await balanceOf(db, "BANK"), 0);

    await assert.rejects(
      () => buyChiller(db, { paymentMode: "BARTER", purchaseDate: "2026-09-01" }),
      /not a way this shop can pay/i,
    );
  });
});

test("depreciation is charged against its own account, never against the cost", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db);
    // (120000 - 12000) / 36 = 3000 a month.
    const preview = await previewDepreciation(db, { periodCode: "2026-09", companyId: COMPANY });
    assert.equal(preview.chargeCount, 1);
    assert.equal(preview.chargeTotal, 3000);
    assert.equal(preview.rows[0].bookValueAfter, 117000);

    await inTransaction(db, async () => {
      const charge = await chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-09", chargeDate: "2026-09-30", companyId: COMPANY, userId: 1 });
      const posted = await postDepreciationEntry(db, { charge: charge.charge, asset: charge.asset, context: context("2026-09-30") });
      await linkChargeEntry(db, { chargeId: charge.charge.id, entryId: posted.entry.id });
    });

    assert.equal(await balanceOf(db, "FIXED_ASSETS"), 120000, "the cost stays, so the price paid is still readable");
    assert.equal(await balanceOf(db, "ACCUMULATED_DEPRECIATION"), -3000);
    assert.equal(await balanceOf(db, "DEPRECIATION_EXPENSE"), 3000);

    const [row] = await listAssets(db, { companyId: COMPANY });
    assert.equal(row.accumulatedAmount, 3000);
    assert.equal(row.bookValue, 117000);
    assert.equal(row.monthsCharged, 1);

    const charges = await listCharges(db, { companyId: COMPANY });
    assert.equal(charges[0].chargeAmount, 3000);
    assert.equal(charges[0].periodCode, "2026-09");
    assert.ok(charges[0].voucherNo, "the charge carries the voucher that posted it");
  });
});

test("a month already charged is never charged twice", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db);
    const once = await inTransaction(db, () => chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-09", chargeDate: "2026-09-30", companyId: COMPANY, userId: 1 }));
    assert.equal(once.error, undefined);

    const twice = await inTransaction(db, () => chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-09", chargeDate: "2026-09-30", companyId: COMPANY, userId: 1 }));
    assert.equal(twice.replayed, true, "the right answer to a run pressed twice, not a failure");
    assert.equal(twice.chargeId, once.charge.id);

    const rows = await db.query("SELECT COUNT(*)::int AS n FROM depreciation_charges WHERE asset_id = $1", [asset.id]);
    assert.equal(rows.rows[0].n, 1);

    // And the preview says why, rather than leaving the asset silently off the list.
    const preview = await previewDepreciation(db, { periodCode: "2026-09", companyId: COMPANY });
    assert.equal(preview.chargeCount, 0);
    assert.equal(preview.rows[0].skipped, true);
    assert.match(preview.rows[0].reason, /already been charged/i);
  });
});

test("nothing is written off a month the shop did not own it", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db);
    const early = await inTransaction(db, () => chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-07", chargeDate: "2026-07-31", companyId: COMPANY, userId: 1 }));
    assert.equal(early.error.code, ASSET_CODES.BEFORE_PURCHASE);

    const preview = await previewDepreciation(db, { periodCode: "2026-07", companyId: COMPANY });
    assert.equal(preview.chargeCount, 0);
    assert.match(preview.rows[0].reason, /after this month/i);
    assert.equal(monthsBetween("2026-08", "2026-07"), -1);
  });
});

test("the last month takes what is left, and nothing goes below what it will still be worth", async () => {
  // 10000 cost, 1000 salvage, 7 months: 9000/7 = 1285.71 a month, which does not divide evenly.
  const plan = [];
  let already = 0;
  for (let month = 0; month < 9; month += 1) {
    const charge = monthlyCharge({
      costAmount: 10000, salvageValue: 1000, usefulLifeMonths: 7,
      alreadyChargedAmount: already, monthsAlreadyCharged: month,
    });
    plan.push(charge.amount);
    already = Math.round((already + charge.amount) * 100) / 100;
  }
  assert.equal(Math.round(already * 100) / 100, 9000, "exactly the depreciable amount, no more and no less");
  assert.deepEqual(plan.slice(7), [0, 0], "and nothing after it is fully written off");
  assert.equal(plan[6], 1285.74, "the seventh month takes the remainder, so no eighth month exists for 3 paise");
  assert.deepEqual(plan.slice(0, 6), Array(6).fill(1285.71));
});

test("an asset written down to its salvage value is skipped, saying so", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db, { costAmount: 10000, salvageValue: 9000, usefulLifeMonths: 2 });
    for (const period of ["2026-09", "2026-10"]) {
      await inTransaction(db, () => chargeDepreciation(db, { assetId: asset.id, periodCode: period, chargeDate: `${period}-28`, companyId: COMPANY, userId: 1 }));
    }
    const [row] = await listAssets(db, { companyId: COMPANY });
    assert.equal(row.accumulatedAmount, 1000);
    assert.equal(row.bookValue, 9000, "never below what the owner said it will still be worth");
    assert.equal(row.fullyCharged, true);

    const refused = await inTransaction(db, () => chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-11", chargeDate: "2026-11-30", companyId: COMPANY, userId: 1 }));
    assert.equal(refused.error.code, ASSET_CODES.NOTHING_TO_CHARGE);
    const preview = await previewDepreciation(db, { periodCode: "2026-11", companyId: COMPANY });
    assert.match(preview.rows[0].reason, /fully written off/i);
  });
});

test("per-asset written-off figures agree to the paisa with the control account", async () => {
  await withShop(async (db) => {
    // `journal_entry_lines` carries no asset column, so the two are computed in different places
    // and have to be checked against each other.
    const chiller = await buyChiller(db);
    const scale = await buyChiller(db, { assetName: "Weighing scale", costAmount: 7000, salvageValue: 0, usefulLifeMonths: 24, purchaseDate: "2026-09-01" });
    for (const period of ["2026-09", "2026-10", "2026-11"]) {
      for (const asset of [chiller, scale]) {
        await inTransaction(db, async () => {
          const charge = await chargeDepreciation(db, { assetId: asset.id, periodCode: period, chargeDate: `${period}-28`, companyId: COMPANY, userId: 1 });
          if (charge.replayed || charge.error) return;
          const posted = await postDepreciationEntry(db, { charge: charge.charge, asset: charge.asset, context: context(`${period}-28`) });
          await linkChargeEntry(db, { chargeId: charge.charge.id, entryId: posted.entry.id });
        });
      }
    }
    const assets = await listAssets(db, { companyId: COMPANY });
    const perAsset = assets.reduce((sum, asset) => sum + asset.accumulatedAmount, 0);
    assert.equal(Math.round(perAsset * 100) / 100, -(await balanceOf(db, "ACCUMULATED_DEPRECIATION")));
  });
});

test("selling equipment names the gain or the loss instead of posting only the money", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db);
    await inTransaction(db, async () => {
      const charge = await chargeDepreciation(db, { assetId: asset.id, periodCode: "2026-09", chargeDate: "2026-09-30", companyId: COMPANY, userId: 1 });
      const posted = await postDepreciationEntry(db, { charge: charge.charge, asset: charge.asset, context: context("2026-09-30") });
      await linkChargeEntry(db, { chargeId: charge.charge.id, entryId: posted.entry.id });
    });
    // Book value is 117000. Sold for 125000, so 8000 of gain.
    const sold = await inTransaction(db, async () => {
      const result = await disposeAsset(db, { assetId: asset.id, disposalDate: "2026-10-05", disposalAmount: 125000, paymentMode: "BANK_TRANSFER", companyId: COMPANY, userId: 1 });
      if (result.error) throw new Error(result.error.message);
      const posted = await postFixedAssetDisposalEntry(db, { asset: result.asset, accumulatedAmount: result.accumulatedAmount, context: context("2026-10-05") });
      if (posted.error) throw new Error(posted.error);
      return result;
    });
    assert.equal(sold.bookValue, 117000);
    assert.equal(sold.result, 8000);

    assert.equal(await balanceOf(db, "FIXED_ASSETS"), 0, "the cost comes off for a thing that has gone");
    assert.equal(await balanceOf(db, "ACCUMULATED_DEPRECIATION"), 0, "and so does what was written off it");
    assert.equal(await balanceOf(db, "ASSET_SALE_GAIN"), -8000);
    assert.equal(await balanceOf(db, "ASSET_SALE_LOSS"), 0);
    assert.equal(await balanceOf(db, "BANK"), 5000, "paid 120000, received 125000");

    const [row] = await listAssets(db, { companyId: COMPANY });
    assert.equal(row.status, "DISPOSED");
    assert.equal(assetTotals([row]).assets, 0, "a sold asset is not what the shop owns");
  });
});

test("scrapping for nothing is a real answer; saying nothing at all is not", async () => {
  await withShop(async (db) => {
    const asset = await buyChiller(db, { costAmount: 5000, salvageValue: 0, usefulLifeMonths: 12 });

    const silent = await inTransaction(db, () => disposeAsset(db, { assetId: asset.id, disposalDate: "2026-10-05", disposalAmount: null, companyId: COMPANY, userId: 1 }));
    assert.equal(silent.error.code, ASSET_CODES.INVALID);
    assert.match(silent.error.message, /Enter 0 if it was scrapped/i);

    const scrapped = await inTransaction(db, async () => {
      const result = await disposeAsset(db, { assetId: asset.id, disposalDate: "2026-10-05", disposalAmount: 0, companyId: COMPANY, userId: 1 });
      const posted = await postFixedAssetDisposalEntry(db, { asset: result.asset, accumulatedAmount: result.accumulatedAmount, context: context("2026-10-05") });
      if (posted.error) throw new Error(posted.error);
      return result;
    });
    assert.equal(scrapped.result, -5000, "the whole book value is a loss");
    assert.equal(await balanceOf(db, "ASSET_SALE_LOSS"), 5000);
    assert.equal(await balanceOf(db, "FIXED_ASSETS"), 0);

    const twice = await inTransaction(db, () => disposeAsset(db, { assetId: asset.id, disposalDate: "2026-10-06", disposalAmount: 100, companyId: COMPANY, userId: 1 }));
    assert.equal(twice.error.code, ASSET_CODES.ALREADY_DISPOSED);
  });
});

test("a wrong entry is cancelled, but not once something has been written off it", async () => {
  await withShop(async (db) => {
    const mistake = await buyChiller(db, { assetName: "Typed twice", costAmount: 9000, salvageValue: 0, usefulLifeMonths: 12 });
    const noReason = await inTransaction(db, () => cancelAsset(db, { assetId: mistake.id, reason: " ", companyId: COMPANY, userId: 1 }));
    assert.equal(noReason.error.code, ASSET_CODES.REASON_REQUIRED);

    const cancelled = await inTransaction(db, async () => {
      const result = await cancelAsset(db, { assetId: mistake.id, reason: "Entered twice", companyId: COMPANY, userId: 1 });
      if (result.error) throw new Error(result.error.message);
      const reversal = await reverseFixedAssetEntry(db, { assetId: mistake.id, reason: "Entered twice", context: { companyId: COMPANY, createdBy: 1 } });
      if (reversal.error) throw new Error(reversal.error);
      return result;
    });
    assert.equal(cancelled.asset.asset_status, "CANCELLED");
    assert.equal(await balanceOf(db, "FIXED_ASSETS"), 0, "the cost comes back off");

    const real = await buyChiller(db, { purchaseDate: "2026-09-01" });
    await inTransaction(db, () => chargeDepreciation(db, { assetId: real.id, periodCode: "2026-09", chargeDate: "2026-09-30", companyId: COMPANY, userId: 1 }));
    const refused = await inTransaction(db, () => cancelAsset(db, { assetId: real.id, reason: "Changed my mind", companyId: COMPANY, userId: 1 }));
    assert.equal(refused.error.code, ASSET_CODES.DEPRECIATED);
    assert.match(refused.error.message, /Correct the entries instead/i);
  });
});

test("a nonsense asset is refused before anything is written", async () => {
  await withShop(async (db) => {
    const cases = [
      [{ assetName: " ", costAmount: 100, usefulLifeMonths: 12 }, /what the equipment is/i],
      [{ assetName: "X", costAmount: 0, usefulLifeMonths: 12 }, /what the equipment cost/i],
      [{ assetName: "X", costAmount: 100, salvageValue: 200, usefulLifeMonths: 12 }, /more than it cost/i],
      [{ assetName: "X", costAmount: 100, usefulLifeMonths: 0 }, /how many months/i],
      [{ assetName: "X", costAmount: 100, usefulLifeMonths: 12, purchaseDate: "" }, /when the equipment was bought/i],
    ];
    for (const [input, expected] of cases) {
      const result = await inTransaction(db, () => createAsset(db, { purchaseDate: "2026-09-01", companyId: COMPANY, branchId: BRANCH, userId: 1, ...input }));
      assert.equal(result.error.code, ASSET_CODES.INVALID);
      assert.match(result.error.message, expected);
    }
    const rows = await db.query("SELECT COUNT(*)::int AS n FROM fixed_assets");
    assert.equal(rows.rows[0].n, 0, "nothing was written");
  });
});
