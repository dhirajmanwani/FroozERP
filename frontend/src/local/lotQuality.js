/**
 * A lot's quality, in the three words the shop already uses.
 *
 * 25 Dec 2026, Dhiraj: "har lot ka rate aur quality thdi different hoti he. Koi lot achaa hota he
 * kisi ka aur kisi ka lot thda halka aa jata he." That is why a hurried tap on whichever lot sat
 * on top was going wrong: the lots were not interchangeable, and the picker showed nothing that
 * said so. Then: "ye app ko kese pta chalega?" -- it cannot. Whoever takes the stock in taps one
 * of these once, and it can be changed afterwards for a lot already on the shelf.
 *
 * Deliberately three, deliberately the owner's own words, and deliberately optional: a lot with no
 * quality set says nothing rather than claiming to be average. Written here so the counter, the
 * stock screens and the server all use one list (`lotQuality.test.mjs`).
 */

/** The stored codes. Short, uppercase, and never translated in the database. */
export const LOT_QUALITY = Object.freeze({
  GOOD: "GOOD",
  FAIR: "FAIR",
  LIGHT: "LIGHT",
});

/** The codes in the order they are offered, best first. */
export const LOT_QUALITY_CODES = Object.freeze([LOT_QUALITY.GOOD, LOT_QUALITY.FAIR, LOT_QUALITY.LIGHT]);

/**
 * What each code is called on screen. The shop says achha / theek / halka, so the app says that
 * too -- a counter hand reading "Grade A" has to translate it, and translating is what the rush
 * does not allow. The English word rides along for anybody new.
 */
export const LOT_QUALITY_LABELS = Object.freeze({
  [LOT_QUALITY.GOOD]: "Achha",
  [LOT_QUALITY.FAIR]: "Theek",
  [LOT_QUALITY.LIGHT]: "Halka",
});

export const LOT_QUALITY_HINTS = Object.freeze({
  [LOT_QUALITY.GOOD]: "Good stock",
  [LOT_QUALITY.FAIR]: "Ordinary stock",
  [LOT_QUALITY.LIGHT]: "Light stock",
});

/** How each one is coloured, so the three are told apart without being read. */
export const LOT_QUALITY_TONES = Object.freeze({
  [LOT_QUALITY.GOOD]: "good",
  [LOT_QUALITY.FAIR]: "fair",
  [LOT_QUALITY.LIGHT]: "light",
});

/**
 * A stored value read back as one of the three codes, or `""` for a lot whose quality nobody set.
 * Anything else -- an old row, a typo, a value from a newer version -- reads as not set, because
 * guessing which of the three somebody meant is how a light crate gets sold as a good one.
 */
export const normalizeLotQuality = (value) => {
  const code = String(value ?? "").trim().toUpperCase();
  return LOT_QUALITY_CODES.includes(code) ? code : "";
};

/** `true` when this is a value the server will accept: one of the three, or nothing at all. */
export const isStorableLotQuality = (value) => {
  const raw = String(value ?? "").trim();
  return raw === "" || normalizeLotQuality(raw) !== "";
};

/**
 * What one lot's quality looks like on screen: `shown` false when nobody has set it, so the caller
 * leaves the space empty instead of printing a dash that reads like a grade of its own.
 */
export const lotQualityChip = (value) => {
  const code = normalizeLotQuality(value);
  if (!code) return { shown: false, code: "", label: "", tone: "", title: "" };
  return {
    shown: true,
    code,
    label: LOT_QUALITY_LABELS[code],
    tone: LOT_QUALITY_TONES[code],
    title: `${LOT_QUALITY_LABELS[code]} - ${LOT_QUALITY_HINTS[code]}`,
  };
};

/** The quality in a sentence, for a cart line or a bill: "Achha" or "" -- never "Quality: -". */
export const lotQualityText = (value) => LOT_QUALITY_LABELS[normalizeLotQuality(value)] || "";

/**
 * Reads a lot's quality off whichever shape it arrived in: the cloud's row, the SQLite snapshot, a
 * cart line, or a sync payload. One reader, so a renamed field is fixed in one place.
 */
export const lotQualityOf = (lot) => normalizeLotQuality(
  lot?.quality_grade ?? lot?.qualityGrade ?? lot?.lot_quality ?? ""
);
