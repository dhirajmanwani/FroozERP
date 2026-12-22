import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { metricValueParts } from "./summaryMetricValue.js";

test("a quantity summary of several units is a list, one part per line", () => {
  const read = metricValueParts("14 BOX • 96.267 KG • 12 PIECE");
  assert.equal(read.list, true);
  assert.deepEqual(read.parts, ["14 BOX", "96.267 KG", "12 PIECE"]);
});

test("one unit, a plain figure and an empty value stay ordinary", () => {
  assert.deepEqual(metricValueParts("96.267 KG"), { list: false, parts: ["96.267 KG"] });
  assert.deepEqual(metricValueParts("₹18,646.01"), { list: false, parts: ["₹18,646.01"] });
  assert.deepEqual(metricValueParts(""), { list: false, parts: [""] });
  assert.deepEqual(metricValueParts(null), { list: false, parts: [""] });
  // A trailing separator is not a second part.
  assert.deepEqual(metricValueParts("14 BOX •"), { list: false, parts: ["14 BOX •".trim()] });
});

test("the tile renders a list as a list, and the stylesheet lets it grow downwards", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /metricValueParts\(/, "SummaryMetric asks what it is showing");
  assert.match(app, /metric-value-list/, "and marks a list so the one-line rules do not apply");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\.metric-value-list\b/);
});
