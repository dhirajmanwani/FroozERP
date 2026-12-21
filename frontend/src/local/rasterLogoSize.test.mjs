import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { rasterLogoWidth } from "./rasterLogoSize.js";

test("the box takes its width from the picture's own proportions", () => {
  // The shipped mark: viewBox 233 19 2504 1313, so 1.907:1.
  assert.equal(rasterLogoWidth({ naturalWidth: 2504, naturalHeight: 1313, boxHeight: 44 }), 84);
  assert.equal(rasterLogoWidth({ naturalWidth: 2504, naturalHeight: 1313, boxHeight: 68 }), 130);
  // An owner's own square logo keeps its square.
  assert.equal(rasterLogoWidth({ naturalWidth: 600, naturalHeight: 600, boxHeight: 44 }), 44);
});

test("a picture that has not loaded, or a box with no height, gets no width at all", () => {
  // Never 0: a zero width would hide the logo on the bill, which is worse than the squash.
  assert.equal(rasterLogoWidth({ naturalWidth: 0, naturalHeight: 0, boxHeight: 44 }), null);
  assert.equal(rasterLogoWidth({ naturalWidth: 2504, naturalHeight: 1313, boxHeight: 0 }), null);
  assert.equal(rasterLogoWidth({ naturalWidth: 2504, naturalHeight: null, boxHeight: 44 }), null);
  assert.equal(rasterLogoWidth({}), null);
  assert.equal(rasterLogoWidth(), null);
});

// The attributes html2canvas needs. Without them it paints the art at the viewBox's own units --
// 2504px wide for the mark -- and the bill carries a logo several times too big, clipped to its
// box. Pinned on the shipped files, because the art is what ships, not the generator.
test("every shipped brand picture carries its own width and height", () => {
  const files = [
    "pep-logo.svg",
    "pep-logo-reversed.svg",
    "pep-logo-on-green.svg",
    "pep-mark.svg",
    "pep-mark-reversed.svg",
    "pep-wordmark.svg",
    "pep-wordmark-reversed.svg",
  ];
  for (const file of files) {
    const svg = readFileSync(new URL(`../../public/branding/${file}`, import.meta.url), "utf8");
    const root = svg.match(/<svg\b[^>]*>/);
    assert.ok(root, `${file} has a root element`);
    const width = root[0].match(/\bwidth="(\d+)"/);
    const height = root[0].match(/\bheight="(\d+)"/);
    const viewBox = root[0].match(/viewBox="([^"]+)"/);
    assert.ok(width && height, `${file} carries width and height on its root`);
    assert.ok(viewBox, `${file} still carries its viewBox`);
    const [, , boxWidth, boxHeight] = viewBox[1].trim().split(/\s+/);
    assert.equal(width[1], boxWidth, `${file}: the width matches its viewBox`);
    assert.equal(height[1], boxHeight, `${file}: the height matches its viewBox`);
  }
});
