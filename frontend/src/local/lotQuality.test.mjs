// A lot's quality in the shop's own words (lotQuality.js), and the App.jsx wiring that sets it at
// stock entry and shows it at the counter.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LOT_QUALITY,
  LOT_QUALITY_CODES,
  LOT_QUALITY_LABELS,
  isStorableLotQuality,
  lotQualityChip,
  lotQualityOf,
  lotQualityText,
  normalizeLotQuality,
} from "./lotQuality.js";

test("there are three grades, best first, in the shop's own words", () => {
  assert.deepEqual(LOT_QUALITY_CODES, ["GOOD", "FAIR", "LIGHT"]);
  assert.deepEqual(LOT_QUALITY_CODES.map((code) => LOT_QUALITY_LABELS[code]), ["Achha", "Theek", "Halka"]);
});

test("a stored value reads back as its code, whatever case it was written in", () => {
  assert.equal(normalizeLotQuality("good"), LOT_QUALITY.GOOD);
  assert.equal(normalizeLotQuality(" Light "), LOT_QUALITY.LIGHT);
  assert.equal(normalizeLotQuality("FAIR"), LOT_QUALITY.FAIR);
});

test("anything that is not one of the three reads as not set, never as a guess", () => {
  assert.equal(normalizeLotQuality(""), "");
  assert.equal(normalizeLotQuality(null), "");
  assert.equal(normalizeLotQuality(undefined), "");
  assert.equal(normalizeLotQuality("A"), "");
  assert.equal(normalizeLotQuality("PREMIUM"), "");
  assert.equal(normalizeLotQuality(3), "");
});

test("the server accepts the three codes and a blank, and nothing else", () => {
  for (const code of LOT_QUALITY_CODES) assert.equal(isStorableLotQuality(code), true);
  assert.equal(isStorableLotQuality(""), true);
  assert.equal(isStorableLotQuality("   "), true);
  assert.equal(isStorableLotQuality(null), true);
  assert.equal(isStorableLotQuality("PREMIUM"), false);
});

test("a lot nobody graded shows nothing, not a dash that reads like a grade", () => {
  const blank = lotQualityChip("");
  assert.equal(blank.shown, false);
  assert.equal(blank.label, "");
  assert.equal(lotQualityText(""), "");
  assert.equal(lotQualityText("PREMIUM"), "");
});

test("a graded lot carries its word, its colour and a line that says what it means", () => {
  const chip = lotQualityChip("LIGHT");
  assert.equal(chip.shown, true);
  assert.equal(chip.label, "Halka");
  assert.equal(chip.tone, "light");
  assert.equal(chip.title, "Halka - Light stock");
  assert.equal(lotQualityText("good"), "Achha");
});

test("the quality is read off a cloud row, a snapshot row or a cart line alike", () => {
  assert.equal(lotQualityOf({ quality_grade: "GOOD" }), LOT_QUALITY.GOOD);
  assert.equal(lotQualityOf({ qualityGrade: "fair" }), LOT_QUALITY.FAIR);
  assert.equal(lotQualityOf({ lot_quality: "LIGHT" }), LOT_QUALITY.LIGHT);
  assert.equal(lotQualityOf({}), "");
  assert.equal(lotQualityOf(null), "");
});

// --- the App.jsx wiring -------------------------------------------------------------------

const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

test("the counter and the stock screens take their words from this one list", () => {
  assert.match(app, /from "\.\/local\/lotQuality"/);
  assert.match(app, /LOT_QUALITY_CODES/);
  assert.match(app, /lotQualityChip\(/);
});

test("stock entry offers the three grades and sends quality_grade", () => {
  assert.match(app, /quality_grade/);
});
