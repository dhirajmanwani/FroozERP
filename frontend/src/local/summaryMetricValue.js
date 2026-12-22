/**
 * What a summary tile is actually showing.
 *
 * 22 Dec 2026, Dhiraj: "sale history me total quantity k letters box k bhr jaa rhe he ... aur
 * dusri box me ghus rhe he". Total Quantity is not one figure, it is a list -- "14 BOX • 96.267 KG
 * • 12 PIECE" -- and every rule on a tile's value is written for one figure: `metric-long` keeps a
 * long number on ONE line (`white-space: nowrap`) and shrinks it to fit, which is right for
 * "−₹2,00,092.23" and wrong for a list, because a list has nothing to shrink to. So it ran out of
 * its tile and over the next one.
 *
 * A list is laid out as a list: one part per line, each part whole. The tile grows downwards,
 * which a grid row allows, instead of sideways, which it does not.
 */

/** The separator the quantity summaries are built with. */
export const METRIC_LIST_SEPARATOR = "•";

/**
 * `{ list, parts }` for a tile's value. `list` is true only when there really are two or more
 * parts: a single "96.267 KG" stays an ordinary figure and keeps the one-line treatment.
 */
export const metricValueParts = (value) => {
  const text = value === null || value === undefined ? "" : String(value);
  if (!text.includes(METRIC_LIST_SEPARATOR)) return { list: false, parts: [text] };
  const parts = text.split(METRIC_LIST_SEPARATOR).map((part) => part.trim()).filter((part) => part !== "");
  if (parts.length < 2) return { list: false, parts: [text.trim()] };
  return { list: true, parts };
};
