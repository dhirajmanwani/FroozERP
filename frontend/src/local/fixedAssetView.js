/**
 * The Equipment screen's logic, away from App.jsx so it can be tested.
 *
 * The screen answers "what does the shop own, and what is it worth now?". A juicer is not stock and
 * not an expense: the cost sits on the balance sheet and a share of it comes off each month. The
 * screen's job is to make that readable without the word depreciation doing all the work.
 */

/** How the shop pays for a piece of equipment. The same modes the rest of the app uses. */
export const ASSET_PAYMENT_MODES = Object.freeze({
  CASH: "Cash",
  BANK_TRANSFER: "Bank transfer",
  CHEQUE: "Cheque",
  UPI: "UPI",
  CARD: "Card",
  CREDIT: "Not paid yet (supplier)",
});

export const ASSET_STATUS_LABELS = Object.freeze({
  ACTIVE: "In use",
  DISPOSED: "Sold or scrapped",
  CANCELLED: "Cancelled",
});

const finite = (value) => {
  // `Number(null)` and `Number("")` are both 0. A figure nobody typed is not a figure of nothing,
  // and this screen has one place where that matters a great deal: what a thing sold for.
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** The tiles above the list. A failed load says so rather than showing a shop that owns nothing. */
export const assetTiles = (payload, { status } = {}) => {
  const failed = String(status || "").toLowerCase() === "failed";
  const totals = payload?.totals || null;
  const tile = (key, label, value) => (
    failed || !totals
      ? { key, label, unknown: true, text: failed ? "Could not be read" : "Loading", amount: null }
      : { key, label, unknown: false, text: "", amount: finite(value) ?? 0 }
  );
  return [
    tile("costTotal", "What the equipment cost", totals?.costTotal),
    tile("accumulatedTotal", "Written off so far", totals?.accumulatedTotal),
    tile("bookValueTotal", "Worth now, in the books", totals?.bookValueTotal),
  ];
};

/** One sentence under the title. "Nothing yet" and "could not be read" are never the same words. */
export const assetHeadline = (payload, { status } = {}) => {
  if (String(status || "").toLowerCase() === "failed") {
    return "The equipment could not be read. Nothing below says what the shop owns.";
  }
  if (!payload || !Array.isArray(payload.assets)) return "Reading the shop's equipment.";
  const totals = payload.totals || {};
  if (!(Number(totals.assets) > 0)) {
    return "No equipment has been recorded. A juicer, a chiller or the fittings go here, not into Expenses — the shop still owns them.";
  }
  const period = payload.preview?.periodCode || "";
  const due = Number(payload.preview?.chargeCount || 0);
  const amount = finite(payload.preview?.chargeTotal) ?? 0;
  const owned = `${totals.assets} ${Number(totals.assets) === 1 ? "thing" : "things"} in use`;
  if (due === 0) {
    return `${owned}. Nothing is left to write off for ${period}.`;
  }
  return `${owned}. ₹${amount.toFixed(2)} is due to be written off for ${period}, across ${due} of them.`;
};

/** The equipment, as rows. */
export const assetRows = (assets = []) => (
  (Array.isArray(assets) ? assets : []).map((asset) => {
    const status = String(asset?.status || "ACTIVE").toUpperCase();
    const cost = finite(asset?.costAmount) ?? 0;
    const accumulated = finite(asset?.accumulatedAmount) ?? 0;
    return {
      id: asset?.id,
      assetName: asset?.assetName || "",
      assetCategory: asset?.assetCategory || null,
      purchaseDate: asset?.purchaseDate || null,
      costAmount: cost,
      salvageValue: finite(asset?.salvageValue) ?? 0,
      usefulLifeMonths: Number(asset?.usefulLifeMonths || 0),
      accumulatedAmount: accumulated,
      bookValue: finite(asset?.bookValue) ?? round2(cost - accumulated),
      monthsCharged: Number(asset?.monthsCharged || 0),
      status,
      statusLabel: ASSET_STATUS_LABELS[status] || status,
      paymentModeLabel: ASSET_PAYMENT_MODES[String(asset?.paymentMode || "").toUpperCase()] || asset?.paymentMode || null,
      supplierName: asset?.supplierName || null,
      disposalDate: asset?.disposalDate || null,
      disposalAmount: finite(asset?.disposalAmount),
      cancellationReason: asset?.cancellationReason || null,
      fullyCharged: asset?.fullyCharged === true,
      live: status === "ACTIVE",
      // What a cancel will be refused for, said before the button is pressed.
      cancelBlocked: Number(asset?.monthsCharged || 0) > 0
        ? "Something has already been written off this, and those months may be signed off. Correct the entries instead."
        : status !== "ACTIVE" ? `This is already ${(ASSET_STATUS_LABELS[status] || status).toLowerCase()}.` : "",
    };
  })
);

/** What a month's run would do, per asset, including the ones it will skip and why. */
export const depreciationPreviewRows = (preview) => (
  (Array.isArray(preview?.rows) ? preview.rows : []).map((row) => ({
    assetId: row?.assetId,
    assetName: row?.assetName || "",
    amount: finite(row?.amount) ?? 0,
    skipped: row?.skipped === true,
    reason: row?.reason || "",
    bookValueAfter: finite(row?.bookValueAfter),
    lastCharge: row?.lastCharge === true,
  }))
);

/** Why a new piece of equipment cannot be saved yet, or an empty message. */
export const assetDraftRefusal = (draft = {}) => {
  if (!String(draft.asset_name || "").trim()) {
    return { message: "Say what the equipment is.", field: "asset-name" };
  }
  const cost = finite(draft.cost_amount);
  if (cost === null || cost <= 0) {
    return { message: "Enter what the equipment cost.", field: "asset-cost" };
  }
  const salvage = finite(draft.salvage_value) ?? 0;
  if (salvage < 0) return { message: "What it will still be worth cannot be less than nothing.", field: "asset-salvage" };
  if (salvage > cost) {
    return { message: "What it will still be worth cannot be more than it cost.", field: "asset-salvage" };
  }
  const months = finite(draft.useful_life_months);
  if (months === null || months <= 0) {
    return { message: "Say how many months the equipment will last.", field: "asset-life" };
  }
  if (!ASSET_PAYMENT_MODES[String(draft.payment_mode || "").toUpperCase()]) {
    return { message: "Say how the equipment was paid for.", field: "asset-payment-mode" };
  }
  return { message: "", field: null };
};

/** What will come off each month, shown while the form is being filled in. */
export const monthlyShare = (draft = {}) => {
  const cost = finite(draft.cost_amount);
  const salvage = finite(draft.salvage_value) ?? 0;
  const months = finite(draft.useful_life_months);
  if (cost === null || months === null || months <= 0) return null;
  if (salvage < 0 || salvage > cost) return null;
  return round2((cost - salvage) / months);
};

/** Why equipment cannot be taken off the books yet, or an empty message. */
export const disposalRefusal = (draft = {}, row = null) => {
  if (!row) return { message: "Pick the equipment that has left the shop.", field: null };
  if (!row.live) {
    return { message: `${row.assetName} is already ${row.statusLabel.toLowerCase()}.`, field: null };
  }
  if (!String(draft.disposal_date || "").trim()) {
    return { message: "Say when it left the shop.", field: "disposal-date" };
  }
  const proceeds = finite(draft.disposal_amount);
  if (proceeds === null) {
    return { message: "Say what it sold for. Enter 0 if it was scrapped for nothing.", field: "disposal-amount" };
  }
  if (proceeds < 0) {
    return { message: "What it sold for cannot be less than nothing.", field: "disposal-amount" };
  }
  return { message: "", field: null };
};

/**
 * What selling it will show in the books: a gain, a loss, or neither.
 *
 * Said before the button is pressed, because the figure is not obvious — it is what the shop got
 * less what was left of the thing in the books, not what it got less what it cost.
 */
export const disposalOutcome = (draft = {}, row = null) => {
  if (!row) return null;
  const proceeds = finite(draft.disposal_amount);
  if (proceeds === null) return null;
  const result = round2(proceeds - row.bookValue);
  if (result === 0) {
    return { result: 0, kind: "EVEN", text: `Sold for exactly what is left of it in the books (₹${row.bookValue.toFixed(2)}). Nothing is gained or lost.` };
  }
  if (result > 0) {
    return { result, kind: "GAIN", text: `₹${result.toFixed(2)} of gain: sold for more than the ₹${row.bookValue.toFixed(2)} left of it in the books.` };
  }
  return { result, kind: "LOSS", text: `₹${Math.abs(result).toFixed(2)} of loss: sold for less than the ₹${row.bookValue.toFixed(2)} left of it in the books.` };
};

/** The charges already made, as rows for the register. */
export const chargeRows = (charges = []) => (
  (Array.isArray(charges) ? charges : []).map((charge) => ({
    id: charge?.id,
    assetId: charge?.assetId,
    assetName: charge?.assetName || "",
    periodCode: charge?.periodCode || "",
    chargeDate: charge?.chargeDate || null,
    chargeAmount: finite(charge?.chargeAmount) ?? 0,
    voucherNo: charge?.voucherNo || null,
  }))
);
