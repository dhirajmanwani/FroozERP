"use strict";

/**
 * A lot's quality, in the three words the shop already uses -- the server's half of the list.
 *
 * 25 Dec 2026, the owner: "har lot ka rate aur quality thdi different hoti he. Koi lot achaa hota he
 * kisi ka aur kisi ka lot thda halka aa jata he." Then: "ye app ko kese pta chalega?" -- it cannot.
 * Whoever takes the stock in taps one of these once, and it can be corrected afterwards for a lot
 * already on the shelf. Nothing in this file ever decides a grade on its own.
 *
 * ## Why the list is written twice
 *
 * `frontend/src/local/lotQuality.js` holds the same three codes and owns the screen words (Achha /
 * Theek / Halka) and the colours. It is an ES module inside the Vite build; this is CommonJS inside
 * the Express server, so neither can require the other. Rather than let that become two lists that
 * drift, `lotQualityGrade.test.js` reads the frontend file and fails if the two sets of codes are
 * not identical. The screen words are deliberately *not* duplicated here: the server stores codes
 * and never renders a label.
 *
 * ## Blank is an answer
 *
 * `""`/NULL means nobody has said, and that stays distinguishable from all three grades everywhere
 * -- column default (none), reader, writer and sync payload. Guessing which of the three somebody
 * meant is how a light crate gets sold as a good one, so an unreadable value is refused with a 400
 * and never coerced into a grade.
 */

/** The stored codes. Short, uppercase, and never translated in the database. */
const LOT_QUALITY_CODES = Object.freeze(["GOOD", "FAIR", "LIGHT"]);

/** Said once, so the refusal below and every message that quotes the list read the same. */
const LOT_QUALITY_CODE_LIST = LOT_QUALITY_CODES.join(", ");

/** The code this value stores as, or `null` for blank. `undefined` for anything else. */
const normalizeLotQualityGrade = (value) => {
  if (value === null || value === undefined) return null;
  const code = String(value).trim().toUpperCase();
  if (code === "") return null;
  return LOT_QUALITY_CODES.includes(code) ? code : undefined;
};

/** `true` when the request carried the field at all -- a key that is absent is not a blank. */
const lotQualityGradeSent = (value) => value !== undefined;

/**
 * What to store, or why not.
 *
 * `{ value, error: null }` with `value` either one of the three codes or `null`, so a caller binds
 * `result.value` straight into SQL. `{ error }` names the field and all three values, because the
 * alternative -- picking the nearest grade, or dropping the field and saving the rest -- is the
 * silent wrong answer: the lot would then read as a grade nobody chose, or as ungraded after
 * somebody did choose, and neither is visible at the counter.
 */
const readLotQualityGrade = (value) => {
  const code = normalizeLotQualityGrade(value);
  if (code === undefined) {
    return {
      value: null,
      error: {
        code: "LOT_QUALITY_INVALID",
        field: "quality_grade",
        allowed: [...LOT_QUALITY_CODES],
        message: `quality_grade must be one of ${LOT_QUALITY_CODE_LIST}, or left blank for a lot whose quality nobody has set.`,
      },
    };
  }
  return { value: code, error: null };
};

module.exports = {
  LOT_QUALITY_CODES,
  LOT_QUALITY_CODE_LIST,
  normalizeLotQualityGrade,
  lotQualityGradeSent,
  readLotQualityGrade,
};
