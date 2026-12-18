/**
 * The GST screen's logic, away from App.jsx so it can be tested.
 *
 * The owner's specification says: "Validate applicable GST rules with a qualified Indian tax
 * professional before production deployment." This screen's main job is to hold that line. It will
 * not offer the switch until a professional has been recorded as having checked the setup, and it
 * says so in the shopkeeper's own words rather than hiding the button.
 *
 * The second job is to never let "nothing to pay" and "we could not work it out" look the same. A
 * fruit shop is mostly nil-rated, so ₹0.00 is very often the true answer — which is exactly why a
 * failure that renders as ₹0.00 would be invisible.
 */

/** Where GST stands. Four states, and a failed read is one of them. */
export const GST_STATE = Object.freeze({
  LOADING: "LOADING",
  FAILED: "FAILED",
  OFF: "OFF",
  NOT_READY: "NOT_READY",
  ON: "ON",
});

const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

export const gstState = (payload, { status } = {}) => {
  if (String(status || "").toLowerCase() === "failed") return GST_STATE.FAILED;
  if (!payload || !Array.isArray(payload.rates)) return GST_STATE.LOADING;
  if (payload.gstEnabled === true) return GST_STATE.ON;
  return Array.isArray(payload.blockers) && payload.blockers.length > 0 ? GST_STATE.NOT_READY : GST_STATE.OFF;
};

/** One sentence saying where GST stands, in plain words. */
export const gstHeadline = (payload, { status } = {}) => {
  const state = gstState(payload, { status });
  if (state === GST_STATE.FAILED) {
    return "The GST setup could not be read. Nothing below says what this shop owes, and nothing here should be used to file a return.";
  }
  if (state === GST_STATE.LOADING) return "Reading the GST setup.";
  if (state === GST_STATE.ON) {
    return "GST is switched on. Every bill is splitting tax out of its total. These figures are an indication for your accountant, not a filed return.";
  }
  if (state === GST_STATE.NOT_READY) {
    const count = payload.blockers.length;
    return `GST is off. ${count === 1 ? "One thing stands" : `${count} things stand`} in the way of switching it on.`;
  }
  return "GST is off, and everything needed to switch it on is in place. Nothing changes in the books until you switch it on.";
};

/**
 * Whether the switch may be offered at all.
 *
 * This is the specification's rule, in the screen: a tax professional's review is what the switch
 * waits for. Switching OFF is always allowed, because it is the rollback.
 */
export const switchAvailability = (payload, { status } = {}) => {
  const state = gstState(payload, { status });
  if (state === GST_STATE.ON) {
    return { canSwitchOn: false, canSwitchOff: true, reason: "" };
  }
  if (state === GST_STATE.FAILED || state === GST_STATE.LOADING) {
    return {
      canSwitchOn: false,
      canSwitchOff: false,
      // Never offered over a state nobody could read -- the same rule the posting switch follows.
      reason: "GST is not switched over a setup that could not be read.",
    };
  }
  if (payload.reviewedByProfessional !== true) {
    return {
      canSwitchOn: false,
      canSwitchOff: false,
      reason: "A qualified tax professional has to check the rates first, and that has to be recorded here. Until then GST cannot be switched on.",
    };
  }
  const blockers = Array.isArray(payload.blockers) ? payload.blockers : [];
  if (blockers.length > 0) {
    return { canSwitchOn: false, canSwitchOff: false, reason: blockers[0] };
  }
  return { canSwitchOn: true, canSwitchOff: false, reason: "" };
};

/** Everything standing in the way, as a list the screen shows. */
export const blockerList = (payload, { status } = {}) => {
  if (String(status || "").toLowerCase() === "failed") {
    return ["The GST setup could not be read, so nothing can be said about whether it is ready."];
  }
  return Array.isArray(payload?.blockers) ? [...payload.blockers] : [];
};

/** The rates, as rows. An unconfirmed rate says so on its own row, not only in a count. */
export const rateRows = (rates = []) => (
  (Array.isArray(rates) ? rates : []).map((rate) => ({
    id: rate?.id,
    hsnCode: rate?.hsnCode || "",
    description: rate?.description || null,
    ratePercent: finite(rate?.ratePercent),
    // Printed deliberately: "0%" and "no rate" must never look the same on a screen either.
    rateLabel: finite(rate?.ratePercent) === null ? "Not set" : `${finite(rate.ratePercent)}%`,
    nilRated: finite(rate?.ratePercent) === 0,
    effectiveFrom: rate?.effectiveFrom || null,
    effectiveTo: rate?.effectiveTo || null,
    confirmed: rate?.confirmed === true,
    confirmationNote: rate?.confirmationNote || null,
    statusLabel: rate?.active === false
      ? "Retired"
      : rate?.confirmed === true ? "Checked by a professional" : "Not checked yet",
    active: rate?.active !== false,
    productCount: Number(rate?.productCount || 0),
  }))
);

/** The summary tiles. A failed read says so instead of showing nothing to pay. */
export const summaryTiles = (payload, { status } = {}) => {
  const state = gstState(payload, { status });
  const summary = payload?.summary || null;
  const unknown = state === GST_STATE.FAILED || state === GST_STATE.LOADING || !summary;
  const text = state === GST_STATE.FAILED ? "Could not be read" : "Loading";
  const tile = (key, label, value) => (
    unknown
      ? { key, label, unknown: true, text, amount: null }
      : { key, label, unknown: false, text: "", amount: finite(value) ?? 0 }
  );
  return [
    tile("outputTotal", "Owed on sales", summary?.outputTotal),
    tile("inputTotal", "Paid on purchases", summary?.inputTotal),
    tile("netPayable", "Indication of what is payable", summary?.netPayable),
  ];
};

/** Output and input, broken down by kind, as rows. */
export const summaryRows = (payload) => {
  const summary = payload?.summary;
  if (!summary) return [];
  return ["CGST", "SGST", "IGST"].map((kind) => ({
    kind,
    output: finite(summary.output?.[kind]) ?? 0,
    input: finite(summary.input?.[kind]) ?? 0,
    net: round2((finite(summary.output?.[kind]) ?? 0) - (finite(summary.input?.[kind]) ?? 0)),
  }));
};

/** Why a rate cannot be saved yet, or an empty message. */
export const rateDraftRefusal = (draft = {}) => {
  if (!String(draft.hsn_code || "").trim()) {
    return { message: "Enter the HSN code this rate is for.", field: "gst-hsn" };
  }
  const rate = finite(draft.rate_percent);
  if (rate === null) {
    // Blank is not nil. Most fresh fruit is genuinely 0%, and that has to be typed on purpose.
    return { message: "Enter the rate as a per cent. Enter 0 if it is nil-rated — a blank is not a zero.", field: "gst-rate" };
  }
  if (rate < 0 || rate > 100) {
    return { message: "A GST rate is between 0 and 100 per cent.", field: "gst-rate" };
  }
  if (!String(draft.effective_from || "").trim()) {
    return { message: "Say from which date this rate applies.", field: "gst-from" };
  }
  return { message: "", field: null };
};

/**
 * What switching GST on will do, said before it is done.
 *
 * It names the assumption, because the assumption is the thing most likely to be wrong for a
 * particular shop, and a person reading this sentence is the last check before a return is filed
 * off it.
 */
export const switchConsequence = (payload) => {
  const inclusive = payload?.pricesIncludeTax !== false;
  return [
    "Every bill from now on will have tax split out of it in the books.",
    inclusive
      ? "Your prices are treated as already including the tax, so a bill's total does not change — only how it is split inside the books."
      : "Tax will be added on top of your prices, so bill totals will go up.",
    "Switching it off again is allowed and changes nothing already posted.",
    "These figures are an indication for your accountant. They are not a filed return, and the order in which each kind of tax is set off is for your accountant to decide.",
  ];
};
