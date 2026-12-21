/**
 * The invoice logo's box, in whole pixels, so a raster cannot get it wrong.
 *
 * ## Why this exists
 *
 * A bill leaves the counter as a picture. `exportElementToPdf` (and `exportElementToPngBlob`, the
 * WhatsApp path) runs html2canvas over the invoice DOM and jsPDF embeds the bitmap, so print, Save
 * as PDF and Send on WhatsApp all go through one rasteriser. html2canvas does not lay the page out
 * again: it reads each element's style and paints it. Anything the browser works out during layout
 * -- `object-fit`, `width: auto` against an intrinsic ratio, a percentage height resolved from a
 * parent sized by its own content -- it does not have, so it falls back to the picture's own size.
 *
 * That is the whole history of this bug:
 *
 * - Before 18 Dec 2026 the box was a fixed 1.6:1 and the picture filled it with `object-fit:
 *   contain`. html2canvas ignores `object-fit` and stretched the 1.907:1 mark into the box, so the
 *   "pép" came out fat on every sent bill while the screen looked right.
 * - The fix for that sized the box by height alone (`width: auto`) and gave the picture `width:
 *   auto; height: 100%`. The screen was then correct, but html2canvas has no layout to resolve
 *   either of those against, so it painted the mark at its intrinsic size -- several times too
 *   big, clipped to the box. Dhiraj reported the same complaint again on 21 Dec.
 *
 * Measured in headless Chromium with the shipped art and the real CSS, capturing the same element
 * twice (Playwright's own screenshot of the live DOM, and `html2canvas(...).toDataURL()`): a box
 * given a width and a height in pixels, holding a picture at `width: 100%; height: 100%`, comes
 * out of the rasteriser identical to the screen. `auto` and percentages do not.
 *
 * So the invoice box is given its width in pixels, worked out from the picture's own proportions.
 * The screen is unchanged -- the number handed to it is the width the browser would have chosen
 * anyway -- and the rasteriser now has nothing left to guess.
 *
 * This also covers an owner's own uploaded logo, whose proportions are not known until it loads
 * and which a CSS rule therefore cannot describe.
 */

const positive = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

/**
 * The width in CSS pixels for a logo box of `boxHeight`, holding a picture of
 * `naturalWidth` x `naturalHeight`.
 *
 * `null` when any of the three is missing or not a positive number -- a picture that has not
 * loaded yet, or a box CSS has not sized. A caller must then leave the box alone rather than write
 * a guessed width onto it: the screen's own CSS is right, and it is only the raster that needs the
 * number.
 *
 * @returns {number|null} whole pixels
 */
export const rasterLogoWidth = ({ naturalWidth, naturalHeight, boxHeight } = {}) => {
  const width = positive(naturalWidth);
  const height = positive(naturalHeight);
  const box = positive(boxHeight);
  if (width === null || height === null || box === null) return null;
  return Math.round(box * (width / height));
};
