/**
 * How far back the bill list is fetched from the cloud, and why it is bounded at all.
 *
 * `GET /sales` listed every bill the branch had ever rung, with no window and no limit, and the
 * desktop asked for it three times in every refresh cycle. The route's own comment said so and
 * asked callers to send a window; none did. On 11 Dec 2026 Render suspended the shop's cloud for
 * passing its 5 GB monthly bandwidth, and this list was the part of that bill which grows for ever:
 * cheap in December because the move to Render was weeks old, and the largest single cost within
 * a few months of ordinary trading.
 *
 * What the list is actually for, which is what makes a window safe: nothing on screen reads it. Its
 * one consumer is the desktop's reference snapshot, which stores other counters' bills into this
 * computer's SQLite so they can be opened and printed offline. Report Center's Sales History is a
 * different thing entirely -- it comes from `/reports/summary` with the period the user chose, so
 * picking "last year" there is unaffected by this window.
 *
 * What the window does cost, stated plainly:
 *
 * - A bill older than the window, rung on ANOTHER counter, will not travel to this one. Bills this
 *   computer rang itself are its own SQLite rows and are never touched by this.
 * - Bills already stored on a counter stay there. Nothing deletes them, so no counter loses a bill
 *   it already holds.
 * - A counter rebuilt from scratch starts with this window of other counters' bills rather than the
 *   whole history. Online, any bill still opens by its own id.
 *
 * 90 days is a quarter: long enough for a return, a reprint or a query about a recent bill, short
 * enough that the list stops growing without bound.
 */
export const SALES_LIST_DAYS = 90;

/** The query the bill-list callers send. One place, so the three of them cannot drift apart. */
export const salesListParams = ({ days = SALES_LIST_DAYS } = {}) => {
  const whole = Number.isInteger(days) && days >= 1 && days <= 3650 ? days : SALES_LIST_DAYS;
  return { days: whole };
};
