"use strict";

/**
 * What one kilo off the mixed pile bills at.
 *
 * ## THE ONE RULE, AND WHERE TO CHANGE IT
 *
 * `looseLineSellingRate` below is the *whole* decision. The owner may well change which lot's rate
 * wins -- newest today, could be the oldest, the dearest, or a weighted average of what the line
 * actually took -- so it is one function with one `for` loop and nothing else in it. Changing the
 * rule means editing `looseLineSellingRate` and the cases in `lotSellSeparately.test.js` that pin
 * it, and nothing else: no caller reads a lot's rate itself, and nothing around the override,
 * discount, combo or zero-rate checks in `buildSalePayload` depends on which lot was picked.
 *
 * ## Today's rule, and why
 *
 * 25 Dec 2026. Old and new crates go into one pile on purpose, so the old stock sells; nobody at
 * the counter knows which lot a kilo came from, so the pile sells at one rate. Where the lots in it
 * carry different rates, that rate is the **newest lot's** -- because the newest crate's rate is the
 * one the owner set today, looking at today's market, and because the alternative undersells: fruit
 * bought dearer this morning would go out at last week's cheaper price for as long as the old
 * crates lasted, which is exactly the stretch when the pile is mostly the new fruit.
 *
 * A lot only counts here if the line may actually take it: the caller passes the rows it allocates
 * from, which already exclude a lot marked "alag bechna hai" (`sell_separately`). A kept-aside
 * crate priced for a kept-aside sale must not set the price of the pile it is not in.
 *
 * `temporary_sale_rate` is 0 on a lot nobody priced separately, and 0 is not a rate -- it means
 * "this lot has no rate of its own", so the product's own `selling_rate` answers instead. That
 * fallback is also what a product with no lots at all gets.
 *
 * The newest lot is asked and no other. It is *not* "the newest lot that happens to carry a rate":
 * completing a purchase bill sets that lot's `temporary_sale_rate` back to 0 and moves the figure
 * onto `products.selling_rate`, so walking further back would price today's pile off some older
 * pending crate's stale rate while the product's own, current rate sat right there unused.
 *
 * A line that *names* a lot does not come through here at all: it bills at that lot's own rate, as
 * it always has.
 */

/**
 * The rate for a line of loose fruit.
 *
 * @param batches the lots the line may take, **oldest first** -- exactly the rows the allocation
 *   walks (`ORDER BY purchase_date, created_at, id`). Newest is therefore the last of them, which
 *   is that ordering reversed and is why this takes the list rather than re-querying: one query,
 *   one answer, and no chance of the rate coming from a lot the allocation could not touch.
 * @param productSellingRate the product's own rate, used when no eligible lot carries one.
 */
const looseLineSellingRate = (batches, productSellingRate) => {
  const rows = Array.isArray(batches) ? batches : [];
  const newest = rows[rows.length - 1];
  const rate = Number(newest?.temporary_sale_rate || 0);
  // Only `> 0`. Reading a stored 0 as "the newest lot's rate is zero" would bill the pile free; a
  // lot at 0 has no rate of its own, which is not the same thing.
  if (Number.isFinite(rate) && rate > 0) return rate;
  return Number(productSellingRate);
};

module.exports = { looseLineSellingRate };
