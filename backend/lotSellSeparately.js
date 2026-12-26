"use strict";

/**
 * "Alag bechna hai" -- the one mark that takes a lot out of the mixed pile.
 *
 * 25 Dec 2026. Fruit is sold loose, and old and new crates are tipped into one pile on purpose so
 * the old stock goes: "vrna purana wala maal log lenge hi nhi. Toh usme mix toh krna hi pdhega."
 * Nobody at the counter can know which lot a kilo came from, so POS stopped asking -- a tap on the
 * fruit bills it, the stock comes off the oldest crates first, and the pile sells at one rate.
 *
 * This mark is the exception the owner asked for: the lot that is *not* in the pile. A crate kept
 * aside and sold at its own price gets its own button at the counter, and while the mark is on, an
 * ordinary loose line can never take a gram of it -- not from the stock it allocates, and not from
 * the "available quantity" a refusal quotes, because a cashier sent after fruit that is sitting on
 * the shelf but is not theirs to sell on that button is worse than a plain "out of stock".
 *
 * ## Why the answer for every existing row is FALSE, and that is a fact
 *
 * There was no mark and no screen to set one, so every crate already in the shop is in the pile --
 * which is what the counter has actually been doing with it. That makes `NOT NULL DEFAULT FALSE`
 * a record of what is true, not a guess, and unlike `quality_grade` beside it there is no third
 * "nobody has said" state to keep legible: a lot is either kept aside or it is not.
 *
 * ## Absent is still not false
 *
 * The same rule `lotQualityGradeSent` exists for. A screen that never mentions the mark -- an older
 * app, or the evening rate entry that reprices a credit bill and rewrites the lot's whole row --
 * sends no key at all, and must leave the mark where somebody put it. `""` and `null` are a
 * cleared tick (back into the pile); `undefined` is "this form was not talking about it".
 */

/** The words a tick arrives as. Written out rather than guessed at, for the reason below. */
const TRUE_WORDS = Object.freeze(["true", "1", "yes", "on"]);
const FALSE_WORDS = Object.freeze(["false", "0", "no", "off"]);

/**
 * `true`/`false` for a value that says so, `undefined` for one that does not.
 *
 * Blank (`null`, `""`, whitespace) reads as `false`: the column cannot hold "unset", and an empty
 * checkbox is an unticked checkbox. Anything else -- "maybe", 2, an object -- is `undefined`, so
 * the caller refuses it. Deliberately not `Boolean(value)`: that reads the string "false" as true,
 * which would mark a lot as kept aside because an app sent the word for the opposite.
 */
const normalizeSellSeparately = (value) => {
  if (value === true || value === false) return value;
  if (value === null || value === undefined) return false;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const word = value.trim().toLowerCase();
  if (word === "") return false;
  if (TRUE_WORDS.includes(word)) return true;
  if (FALSE_WORDS.includes(word)) return false;
  return undefined;
};

/** `true` when the request carried the field at all -- a key that is absent is not an untick. */
const sellSeparatelySent = (value) => value !== undefined;

/**
 * What to store, or why not.
 *
 * `{ value, error: null }` with `value` a real boolean, so a caller binds `result.value` straight
 * into SQL. `{ error }` names the field, because the alternative -- reading an unrecognised value
 * as `false` and saving the rest -- puts a lot the owner set aside back into the pile, where the
 * next loose line sells it at the pile's rate and nobody finds out until the crate is gone.
 */
const readSellSeparately = (value) => {
  const mark = normalizeSellSeparately(value);
  if (mark === undefined) {
    return {
      value: false,
      error: {
        code: "LOT_SELL_SEPARATELY_INVALID",
        field: "sell_separately",
        allowed: [true, false],
        message: "sell_separately must be true or false: true for a lot kept aside and sold at its own rate, false for a lot in the mixed pile.",
      },
    };
  }
  return { value: mark, error: null };
};

module.exports = {
  TRUE_WORDS,
  FALSE_WORDS,
  normalizeSellSeparately,
  sellSeparatelySent,
  readSellSeparately,
};
