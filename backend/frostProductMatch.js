"use strict";

/**
 * Which of the shop's products a FROST question names (owner, 5 Dec 2026: "stock sold kitne hue
 * he aur na frost iska jawab de paa rha he"). "kinnow kitna bika" names Desi Kinnow; "apple kitna
 * bika" names every apple. Pure: no database, no network.
 *
 * A product whose whole name is in the question wins outright ("shimla apple" names Shimla Apple,
 * not every apple). Otherwise a product is named when one of its own words is a whole word of the
 * question, leaving out words that describe rather than name ("desi", "fresh", "premium"...).
 */

const DESCRIBING_WORDS = new Set([
  "desi", "fresh", "local", "premium", "imported", "big", "small", "large", "medium", "box", "pack",
  "packet", "loose", "special", "new", "old", "red", "green", "yellow", "the", "and", "kg",
]);

const wordsOf = (text) => String(text || "")
  .toLowerCase()
  .replace(/[^a-z0-9ऀ-ॿ]+/g, " ")
  .split(" ")
  .filter(Boolean);

const matchProductsInQuestion = (products, question) => {
  const list = Array.isArray(products) ? products : [];
  const questionWords = wordsOf(question);
  if (!questionWords.length || !list.length) return [];
  const asked = ` ${questionWords.join(" ")} `;
  const whole = list.filter((product) => {
    const name = wordsOf(product?.product_name).join(" ");
    return name && asked.includes(` ${name} `);
  });
  if (whole.length) return whole;
  const askedWords = new Set(questionWords);
  return list.filter((product) => wordsOf(product?.product_name)
    .some((word) => word.length >= 3 && !DESCRIBING_WORDS.has(word) && askedWords.has(word)));
};

module.exports = { matchProductsInQuestion };
