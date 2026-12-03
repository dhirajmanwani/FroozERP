"use strict";

/**
 * The rebate slab formula (`rebateFormula.js`, 2 Dec 2026): `amount × 105 / 107` is what is paid,
 * and the rebate is amount - that. The vectors are shared with the frontend copy's suite
 * (`frontend/src/local/rebateFormula.test.mjs`), which also checks the two files are the same code.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  FORMULA_MAX_LENGTH,
  parseRebateFormula,
  evaluateRebateFormula,
  payableByFormula,
  rebateByFormula,
  validateRebateFormula,
  rebateFormulaLabel,
  rebateFormulaPreview,
  isBlankRebateFormula,
} = require("./rebateFormula");

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, "rebateFormula.vectors.json"), "utf8"));

test("the owner's example: ₹10,700 at amount × 105 / 107 pays ₹10,500 and the rebate is ₹200", () => {
  assert.equal(payableByFormula("amount × 105 / 107", 10700), 10500);
  assert.equal(rebateByFormula("amount × 105 / 107", 10700), 200);
  // 2% of 10,700 would be 214: the formula is not the percent.
  assert.equal(rebateByFormula("amount × 105 / 107", 100000), 1869.16);
});

test("shared vectors: what is paid and the rebate, to the paisa", () => {
  assert.ok(VECTORS.evaluate.length >= 15);
  for (const vector of VECTORS.evaluate) {
    const result = evaluateRebateFormula(vector.formula, vector.amount);
    assert.equal(result.ok, true, `${vector.formula}: ${result.error}`);
    assert.equal(result.payable, vector.payable, `${vector.formula} on ${vector.amount}`);
    assert.equal(result.rebate, vector.rebate, `${vector.formula} on ${vector.amount}`);
  }
});

test("shared vectors: the formula is written back one way", () => {
  for (const vector of VECTORS.normalized) {
    assert.equal(parseRebateFormula(vector.formula).normalized, vector.normalized, vector.formula);
  }
});

test("shared vectors: anything but amount, numbers, + - × ÷ ( ) and % is refused with a sentence", () => {
  for (const vector of VECTORS.refused) {
    const parsed = parseRebateFormula(vector.formula);
    assert.equal(parsed.ok, false, `${JSON.stringify(vector.formula)} must be refused`);
    assert.ok(parsed.error.includes(vector.error), `${JSON.stringify(vector.formula)}: ${parsed.error}`);
    // A refused formula has no value: NaN, never a rebate of 0.
    assert.ok(Number.isNaN(payableByFormula(vector.formula, 10700)));
    assert.ok(Number.isNaN(rebateByFormula(vector.formula, 10700)));
  }
});

test("shared vectors: a formula is checked on ₹10,000 and ₹1 before it is saved", () => {
  for (const vector of VECTORS.validation) {
    const checked = validateRebateFormula(vector.formula);
    assert.equal(checked.ok, vector.ok, `${vector.formula}: ${checked.error}`);
    if (!vector.ok) assert.ok(checked.error.includes(vector.error), `${vector.formula}: ${checked.error}`);
  }
});

test("shared vectors: labels and the Settings preview line", () => {
  for (const vector of VECTORS.labels) assert.equal(rebateFormulaLabel(vector.formula), vector.label, vector.formula);
  for (const vector of VECTORS.previews) {
    const preview = rebateFormulaPreview(vector.formula);
    assert.equal(preview.text, vector.text, vector.formula);
    assert.equal(preview.isError, vector.isError, vector.formula);
  }
});

test("blank is no formula; very long or deeply bracketed text is refused, not run", () => {
  assert.equal(isBlankRebateFormula(null), true);
  assert.equal(isBlankRebateFormula(undefined), true);
  assert.equal(isBlankRebateFormula("  "), true);
  assert.equal(isBlankRebateFormula("amount"), false);
  assert.equal(parseRebateFormula(null).empty, true);

  const long = `amount${" + 0".repeat(FORMULA_MAX_LENGTH)}`;
  assert.match(parseRebateFormula(long).error, /under 120 characters/);
  const deep = `${"(".repeat(30)}amount${")".repeat(30)}`;
  assert.equal(parseRebateFormula(deep).error, "The formula has too many brackets.");
  const signs = `${"-".repeat(60)}amount`;
  assert.equal(parseRebateFormula(signs).error, "The formula has too many signs in a row.");
  assert.equal(parseRebateFormula(12345).ok, false, "a number is not a formula: it has no amount");
});

test("a missing bill amount is an error, never a payment of 0", () => {
  for (const amount of [null, undefined, "", "abc", Number.NaN]) {
    const result = evaluateRebateFormula("amount × 105 / 107", amount);
    assert.equal(result.ok, false);
    assert.ok(Number.isNaN(result.payable));
  }
});

test("the module never hands text to eval or Function", () => {
  const code = fs.readFileSync(path.join(__dirname, "rebateFormula.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\beval\s*\(/);
  assert.doesNotMatch(code, /\bFunction\s*\(/);
  assert.doesNotMatch(code, /\bnew\s+Function\b/);
  assert.doesNotMatch(code, /\bwith\s*\(/);
});
