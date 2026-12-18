import test from "node:test";
import assert from "node:assert/strict";

import {
  GST_STATE,
  blockerList,
  gstHeadline,
  gstState,
  rateDraftRefusal,
  rateRows,
  summaryRows,
  summaryTiles,
  switchAvailability,
  switchConsequence,
} from "./gstView.js";

const payload = (extra = {}) => ({
  rates: [],
  blockers: [],
  reviewedByProfessional: true,
  pricesIncludeTax: true,
  gstEnabled: false,
  unsetProductCount: 0,
  unsetProductNames: [],
  unconfirmedRateCount: 0,
  summary: {
    output: { CGST: 90, SGST: 90, IGST: 0 },
    input: { CGST: 25, SGST: 25, IGST: 0 },
    outputTotal: 180,
    inputTotal: 50,
    netPayable: 130,
  },
  ...extra,
});

test("a failed read never looks like nothing to pay", () => {
  assert.equal(gstState(null, { status: "failed" }), GST_STATE.FAILED);
  const headline = gstHeadline(null, { status: "failed" });
  assert.match(headline, /could not be read/i);
  assert.match(headline, /should be used to file a return/i);
  // This is the one that matters most: a fruit shop's true answer is very often ₹0.00, so a failure
  // rendering as ₹0.00 would be invisible.
  for (const tile of summaryTiles(null, { status: "failed" })) {
    assert.equal(tile.unknown, true);
    assert.equal(tile.amount, null);
    assert.equal(tile.text, "Could not be read");
  }
  assert.match(blockerList(null, { status: "failed" })[0], /could not be read/i);
});

test("the switch is not offered until a tax professional has checked the rates", () => {
  const unreviewed = payload({ reviewedByProfessional: false, blockers: ["A tax professional has not yet been recorded as having checked this setup."] });
  assert.equal(gstState(unreviewed), GST_STATE.NOT_READY);
  const availability = switchAvailability(unreviewed);
  assert.equal(availability.canSwitchOn, false);
  assert.match(availability.reason, /qualified tax professional/i);
  // And not over a setup nobody could read either.
  assert.equal(switchAvailability(null, { status: "failed" }).canSwitchOn, false);
  assert.match(switchAvailability(null, { status: "failed" }).reason, /could not be read/i);
});

test("once everything is in place the switch is offered, and switching off is always allowed", () => {
  const ready = payload();
  assert.equal(gstState(ready), GST_STATE.OFF);
  assert.deepEqual(switchAvailability(ready), { canSwitchOn: true, canSwitchOff: false, reason: "" });
  const on = payload({ gstEnabled: true });
  assert.equal(gstState(on), GST_STATE.ON);
  const availability = switchAvailability(on);
  assert.equal(availability.canSwitchOff, true, "switching off is the rollback and is never blocked");
  assert.equal(availability.canSwitchOn, false);
});

test("a blocker that is not the review still stops the switch, and is named", () => {
  const blocked = payload({ blockers: ["3 product(s) have no HSN code, so no rate can be worked out for them."] });
  const availability = switchAvailability(blocked);
  assert.equal(availability.canSwitchOn, false);
  assert.match(availability.reason, /no HSN code/);
  assert.match(gstHeadline(blocked), /One thing stands in the way/);
  assert.equal(blockerList(blocked).length, 1);
});

test("0% and 'no rate' never look the same on screen", () => {
  const [nil, unset] = rateRows([
    { id: 1, hsnCode: "0804", ratePercent: 0, confirmed: true, active: true, productCount: 12 },
    { id: 2, hsnCode: "2009", ratePercent: null, confirmed: false, active: true },
  ]);
  assert.equal(nil.rateLabel, "0%");
  assert.equal(nil.nilRated, true);
  assert.equal(nil.statusLabel, "Checked by a professional");
  assert.equal(unset.rateLabel, "Not set");
  assert.equal(unset.nilRated, false);
  assert.equal(unset.statusLabel, "Not checked yet");
  const [retired] = rateRows([{ id: 3, hsnCode: "0804", ratePercent: 5, confirmed: true, active: false }]);
  assert.equal(retired.statusLabel, "Retired");
});

test("a rate is refused until it is typed on purpose, and nil has to be typed", () => {
  assert.equal(rateDraftRefusal({}).field, "gst-hsn");
  const blank = rateDraftRefusal({ hsn_code: "0804" });
  assert.equal(blank.field, "gst-rate");
  assert.match(blank.message, /a blank is not a zero/i);
  assert.equal(rateDraftRefusal({ hsn_code: "0804", rate_percent: "101" }).field, "gst-rate");
  assert.equal(rateDraftRefusal({ hsn_code: "0804", rate_percent: "0" }).field, "gst-from");
  assert.equal(rateDraftRefusal({ hsn_code: "0804", rate_percent: "0", effective_from: "2026-04-01" }).message, "");
});

test("the summary breaks down by kind and nets each one", () => {
  const rows = summaryRows(payload());
  assert.deepEqual(rows.map((row) => row.kind), ["CGST", "SGST", "IGST"]);
  assert.equal(rows[0].net, 65);
  assert.equal(rows[2].net, 0);
  assert.deepEqual(summaryRows({}), []);
  const tiles = summaryTiles(payload());
  assert.equal(tiles.find((tile) => tile.key === "netPayable").amount, 130);
});

test("what switching on will do is said before it is done, assumption included", () => {
  const lines = switchConsequence(payload());
  assert.ok(lines.some((line) => /already including the tax/i.test(line)));
  assert.ok(lines.some((line) => /not a filed return/i.test(line)));
  const onTop = switchConsequence(payload({ pricesIncludeTax: false }));
  assert.ok(onTop.some((line) => /bill totals will go up/i.test(line)));
});

test("GST switched on says the figures are an indication, not a return", () => {
  assert.match(gstHeadline(payload({ gstEnabled: true })), /not a filed return/i);
  assert.match(gstHeadline(payload()), /Nothing changes in the books until you switch it on/i);
});
