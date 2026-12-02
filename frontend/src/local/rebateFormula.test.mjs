import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as frontend from "./rebateFormula.js";

// The rebate slab formula's two copies: this one (Settings preview, Purchase Entry and Pay
// Supplier offline) and `backend/rebateFormula.js` (the money that is saved). They must be the same
// code, and both run the shared vectors.
const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.join(here, "..", "..", "..", "backend");
const require = createRequire(import.meta.url);
const backend = require(path.join(backendDir, "rebateFormula.js"));
const VECTORS = JSON.parse(fs.readFileSync(path.join(backendDir, "rebateFormula.vectors.json"), "utf8"));

const mirrorBody = (file) => {
  const source = fs.readFileSync(file, "utf8");
  const start = source.indexOf("// ---- MIRROR START");
  const end = source.indexOf("// ---- MIRROR END");
  assert.ok(start >= 0 && end > start, `${file} has lost its MIRROR markers`);
  return source.slice(start, end);
};

test("the frontend and backend formula code is the same, word for word", () => {
  assert.equal(
    mirrorBody(path.join(here, "rebateFormula.js")),
    mirrorBody(path.join(backendDir, "rebateFormula.js")),
    "edit both copies of rebateFormula.js together",
  );
  assert.deepEqual(Object.keys(frontend).sort(), Object.keys(backend).sort(), "the two copies export the same names");
});

for (const [name, formula] of [["frontend", frontend], ["backend", backend]]) {
  test(`${name}: shared vectors for what is paid and the rebate`, () => {
    for (const vector of VECTORS.evaluate) {
      assert.equal(formula.payableByFormula(vector.formula, vector.amount), vector.payable, `${vector.formula} on ${vector.amount}`);
      assert.equal(formula.rebateByFormula(vector.formula, vector.amount), vector.rebate, `${vector.formula} on ${vector.amount}`);
    }
  });

  test(`${name}: shared vectors for the written form, refusals, checks, labels and previews`, () => {
    for (const vector of VECTORS.normalized) {
      assert.equal(formula.parseRebateFormula(vector.formula).normalized, vector.normalized, vector.formula);
    }
    for (const vector of VECTORS.refused) {
      const parsed = formula.parseRebateFormula(vector.formula);
      assert.equal(parsed.ok, false, JSON.stringify(vector.formula));
      assert.ok(parsed.error.includes(vector.error), `${JSON.stringify(vector.formula)}: ${parsed.error}`);
      assert.ok(Number.isNaN(formula.rebateByFormula(vector.formula, 10700)), "a refused formula is no number, not 0");
    }
    for (const vector of VECTORS.validation) {
      const checked = formula.validateRebateFormula(vector.formula);
      assert.equal(checked.ok, vector.ok, `${vector.formula}: ${checked.error}`);
      if (!vector.ok) assert.ok(checked.error.includes(vector.error), `${vector.formula}: ${checked.error}`);
    }
    for (const vector of VECTORS.labels) assert.equal(formula.rebateFormulaLabel(vector.formula), vector.label, vector.formula);
    for (const vector of VECTORS.previews) {
      assert.deepEqual(
        [formula.rebateFormulaPreview(vector.formula).text, formula.rebateFormulaPreview(vector.formula).isError],
        [vector.text, vector.isError],
        vector.formula,
      );
    }
  });
}

test("injection attempts never reach anything that runs code", () => {
  let touched = false;
  const trap = { toString() { touched = true; return "amount"; } };
  // A non-string is read as text once, and only as text.
  assert.equal(frontend.parseRebateFormula(trap).ok, true);
  assert.equal(touched, true);
  for (const text of ["constructor.constructor('return process')()", "amount.__proto__", "globalThis", "require('fs')", "import('x')"]) {
    assert.equal(frontend.parseRebateFormula(text).ok, false, text);
  }
});
