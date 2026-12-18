import test from "node:test";
import assert from "node:assert/strict";

import {
  assetDraftRefusal,
  assetHeadline,
  assetRows,
  assetTiles,
  chargeRows,
  depreciationPreviewRows,
  disposalOutcome,
  disposalRefusal,
  monthlyShare,
} from "./fixedAssetView.js";

const chiller = (extra = {}) => ({
  id: 1,
  assetName: "Cold room chiller",
  assetCategory: "Equipment",
  purchaseDate: "2026-08-10",
  costAmount: 120000,
  salvageValue: 12000,
  usefulLifeMonths: 36,
  accumulatedAmount: 3000,
  bookValue: 117000,
  monthsCharged: 1,
  status: "ACTIVE",
  paymentMode: "BANK_TRANSFER",
  fullyCharged: false,
  ...extra,
});

const payload = (extra = {}) => ({
  assets: [chiller()],
  totals: { assets: 1, costTotal: 120000, accumulatedTotal: 3000, bookValueTotal: 117000, disposed: 0 },
  preview: { periodCode: "2026-12", chargeCount: 1, chargeTotal: 3000, skippedCount: 0, rows: [] },
  charges: [],
  ...extra,
});

test("a failed load says so and never shows a shop that owns nothing", () => {
  const headline = assetHeadline(null, { status: "failed" });
  assert.match(headline, /could not be read/i);
  assert.doesNotMatch(headline, /No equipment has been recorded/i);
  for (const tile of assetTiles(null, { status: "failed" })) {
    assert.equal(tile.unknown, true);
    assert.equal(tile.amount, null);
  }
});

test("an empty list says where equipment belongs, which is not Expenses", () => {
  const headline = assetHeadline({ assets: [], totals: { assets: 0 }, preview: {} });
  assert.match(headline, /not into Expenses/);
  assert.match(headline, /still owns them/);
});

test("the headline names what is due this month, and says plainly when nothing is", () => {
  assert.match(assetHeadline(payload()), /₹3000\.00 is due to be written off for 2026-12/);
  const done = assetHeadline(payload({ preview: { periodCode: "2026-12", chargeCount: 0, chargeTotal: 0, rows: [] } }));
  assert.match(done, /Nothing is left to write off for 2026-12/);
});

test("the monthly share is shown while the form is being filled in", () => {
  assert.equal(monthlyShare({ cost_amount: "120000", salvage_value: "12000", useful_life_months: "36" }), 3000);
  // A blank salvage is nothing, which is normal. A blank cost or life is not a figure at all.
  assert.equal(monthlyShare({ cost_amount: "12000", salvage_value: "", useful_life_months: "12" }), 1000);
  assert.equal(monthlyShare({ cost_amount: "", useful_life_months: "12" }), null);
  assert.equal(monthlyShare({ cost_amount: "100", useful_life_months: "0" }), null);
  assert.equal(monthlyShare({ cost_amount: "100", salvage_value: "200", useful_life_months: "12" }), null, "nonsense shows no figure at all");
});

test("a nonsense piece of equipment is refused, field by field", () => {
  assert.equal(assetDraftRefusal({}).field, "asset-name");
  assert.equal(assetDraftRefusal({ asset_name: "Juicer" }).field, "asset-cost");
  assert.equal(assetDraftRefusal({ asset_name: "Juicer", cost_amount: "100", salvage_value: "200" }).field, "asset-salvage");
  assert.equal(assetDraftRefusal({ asset_name: "Juicer", cost_amount: "100" }).field, "asset-life");
  assert.equal(assetDraftRefusal({ asset_name: "Juicer", cost_amount: "100", useful_life_months: "12" }).field, "asset-payment-mode");
  assert.equal(assetDraftRefusal({ asset_name: "Juicer", cost_amount: "100", useful_life_months: "12", payment_mode: "CASH" }).message, "");
});

test("a row says what cannot be cancelled and why, before the button is pressed", () => {
  const [charged] = assetRows([chiller()]);
  assert.match(charged.cancelBlocked, /Correct the entries instead/);
  const [fresh] = assetRows([chiller({ monthsCharged: 0, accumulatedAmount: 0, bookValue: 120000 })]);
  assert.equal(fresh.cancelBlocked, "");
  const [sold] = assetRows([chiller({ monthsCharged: 0, status: "DISPOSED" })]);
  assert.match(sold.cancelBlocked, /already sold or scrapped/i);
  assert.equal(sold.live, false);
});

test("what selling it will show is said before the button is pressed", () => {
  const [row] = assetRows([chiller()]);
  // Gain and loss are measured against what is LEFT of it, not against what it cost.
  const gain = disposalOutcome({ disposal_amount: "125000" }, row);
  assert.equal(gain.kind, "GAIN");
  assert.equal(gain.result, 8000);
  assert.match(gain.text, /₹117000\.00 left of it/);
  const loss = disposalOutcome({ disposal_amount: "100000" }, row);
  assert.equal(loss.kind, "LOSS");
  assert.match(loss.text, /₹17000\.00 of loss/);
  assert.equal(disposalOutcome({ disposal_amount: "117000" }, row).kind, "EVEN");
  // Scrapped for nothing is a real answer; nothing typed is not an answer at all.
  assert.equal(disposalOutcome({ disposal_amount: "0" }, row).result, -117000);
  assert.equal(disposalOutcome({ disposal_amount: "" }, row), null);
});

test("a disposal is refused until it says when and for how much", () => {
  const [row] = assetRows([chiller()]);
  assert.match(disposalRefusal({}, null).message, /Pick the equipment/);
  assert.equal(disposalRefusal({}, row).field, "disposal-date");
  const refusal = disposalRefusal({ disposal_date: "2026-12-18" }, row);
  assert.equal(refusal.field, "disposal-amount");
  assert.match(refusal.message, /Enter 0 if it was scrapped/);
  assert.equal(disposalRefusal({ disposal_date: "2026-12-18", disposal_amount: "0" }, row).message, "");
  const [sold] = assetRows([chiller({ status: "DISPOSED" })]);
  assert.match(disposalRefusal({ disposal_date: "2026-12-18", disposal_amount: "0" }, sold).message, /already/i);
});

test("the preview lists what it will skip and why, never silently leaving it out", () => {
  const rows = depreciationPreviewRows({
    rows: [
      { assetId: 1, assetName: "Chiller", amount: 3000, skipped: false, bookValueAfter: 114000 },
      { assetId: 2, assetName: "Old scale", amount: 0, skipped: true, reason: "Fully written off already." },
    ],
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].skipped, false);
  assert.equal(rows[1].skipped, true);
  assert.match(rows[1].reason, /Fully written off/);
});

test("charges carry the voucher that posted them", () => {
  const rows = chargeRows([{ id: 9, assetId: 1, assetName: "Chiller", periodCode: "2026-11", chargeAmount: 3000, voucherNo: "DEP-9" }]);
  assert.equal(rows[0].voucherNo, "DEP-9");
  assert.equal(rows[0].chargeAmount, 3000);
  assert.equal(chargeRows([{ id: 10 }])[0].voucherNo, null);
});
