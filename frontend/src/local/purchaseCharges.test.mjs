import test from "node:test";
import assert from "node:assert/strict";
import { buildChargesForBill } from "./otherCharges.js";
import {
  purchaseChargeSelections,
  purchaseChargesPayload,
  purchaseChargesProblem,
  typedOtherCharges,
} from "./purchaseCharges.js";

const chargeTypes = [
  { id: 7, charge_name: "Crate", basis: "FLAT", flat_rate: 25, active: true },
  { id: 8, charge_name: "Delivery", basis: "SLAB", measure_unit: "km", slabs: [{ upto: 10, rate: 100 }], active: true },
];

test("crates are priced at the shop's rate, or at the supplier's typed rate per crate", () => {
  const priced = buildChargesForBill(chargeTypes, [
    { charge_type_id: 7, quantity: 12, measurement: "", manualAmount: "" },
    { charge_type_id: "7", quantity: "4", measurement: "", manualAmount: "30" },
  ]);
  assert.equal(priced.refusals.length, 0);
  assert.equal(priced.otherChargesAmount, 12 * 25 + 4 * 30);
  assert.deepEqual(purchaseChargesPayload(priced.lines), [
    { charge_type_id: 7, quantity: 12, measurement: null, manual_amount: null },
    // The server multiplies manual_amount by quantity, so the rate goes, not the line's 120.
    { charge_type_id: 7, quantity: 4, measurement: null, manual_amount: 30 },
  ]);
});

test("a measured charge sends its measurement", () => {
  const priced = buildChargesForBill(chargeTypes, [{ charge_type_id: 8, quantity: 1, measurement: "8" }]);
  assert.deepEqual(purchaseChargesPayload(priced.lines), [{ charge_type_id: 8, quantity: 1, measurement: 8, manual_amount: null }]);
});

test("a charge that cannot price itself stops the save with its own words, never as 0", () => {
  const priced = buildChargesForBill(chargeTypes, [{ charge_type_id: 8, quantity: 1, measurement: "40" }]);
  assert.equal(priced.otherChargesAmount, 0);
  assert.match(purchaseChargesProblem(priced), /Delivery has rates up to 10 km, and this is 40/);
  assert.equal(purchaseChargesProblem(buildChargesForBill(chargeTypes, [])), "");
  const gone = buildChargesForBill(chargeTypes, [{ charge_type_id: 99, quantity: 1 }]);
  assert.match(purchaseChargesProblem(gone), /no longer set up/);
});

test("edit prefill: saved lines become selections, typed rates stay typed", () => {
  const rows = [
    { charge_type_id: 7, charge_name: "Crate", quantity: "12.000", measurement: null, rate: "25.00", amount: "300.00", manual: false },
    { charge_type_id: 7, charge_name: "Crate", quantity: "4.000", measurement: null, rate: "30.00", amount: "120.00", manual: true },
    { charge_type_id: null, charge_name: "Deleted type", quantity: "1", rate: "10", amount: "10", manual: true },
  ];
  assert.deepEqual(purchaseChargeSelections(rows), [
    { charge_type_id: 7, quantity: 12, measurement: "", manualAmount: "" },
    { charge_type_id: 7, quantity: 4, measurement: "", manualAmount: "30" },
  ]);
  assert.deepEqual(purchaseChargeSelections(undefined), []);
});

test("the typed Other charges box is the bill's other charges less its charge lines", () => {
  assert.equal(typedOtherCharges({ other_charges: "470.00", purchase_charges: [{ charge_type_id: 7, amount: "300.00" }, { charge_type_id: 7, amount: "120.00" }] }), 50);
  assert.equal(typedOtherCharges({ other_charges: "470.00" }), 470, "no lines known: the whole figure is typed");
  assert.equal(typedOtherCharges({ other_charges: "100.00", purchase_charges: [{ charge_type_id: 7, amount: "300.00" }] }), 0, "never below 0");
  assert.equal(typedOtherCharges({ other_charges: null }), 0);
  // A line whose charge type was deleted is not a selection any more; its money stays typed.
  assert.equal(typedOtherCharges({ other_charges: "310.00", purchase_charges: [{ charge_type_id: 7, amount: "300.00" }, { charge_type_id: null, amount: "10.00" }] }), 10);
});

test("the POS sends a typed charge as its rate, because the server multiplies it by the quantity", async () => {
  const { readFile } = await import("node:fs/promises");
  const app = await readFile(new URL("../App.jsx", import.meta.url), "utf8");
  assert.equal((app.match(/manual_amount: line\.manual \? line\.rate : null/g) || []).length, 2);
  assert.doesNotMatch(app, /manual_amount: line\.manual \? line\.amount/);
});
