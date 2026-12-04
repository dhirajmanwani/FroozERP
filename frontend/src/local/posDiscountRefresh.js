/**
 * An open POS fetches its discounts itself.
 *
 * POS used to learn of a discount only from the full refresh that follows a clean sync cycle: up
 * to a minute after the change, and never while a sync kept failing (one refused change, a pull
 * error). A discount started or switched off on the Discounts screen of one computer did not show
 * on a counter's open POS, which billed the old price until someone signed in again (4 Dec 2026,
 * "discount screen ho toh gyi pr pos se sync shayad nhi hui he ache se").
 *
 * Now POS asks for its discounts (lot discounts, bill-total slabs, product slabs and the slab
 * switch) the moment it is opened and every `POS_DISCOUNT_REFRESH_MS` while it stays open, apart
 * from sync. Local Only asks nothing: the till keeps what it has and nothing is sent.
 */

export const POS_DISCOUNT_REFRESH_MS = 30_000;

/** Never twice within this, so opening POS right after a refresh does not ask again at once. */
export const POS_DISCOUNT_MIN_GAP_MS = 5_000;

/**
 * Whether POS should ask for its discounts now. `view` is the open screen ("sales" is POS),
 * `lastRefreshedAt` when it last asked (ms, 0 for never).
 */
export const shouldRefreshPosDiscounts = ({ view, signedIn = false, localOnly = false, online = true, lastRefreshedAt = 0, now = Date.now() } = {}) => {
  if (view !== "sales" || !signedIn) return false;
  if (localOnly || online === false) return false;
  const last = Number(lastRefreshedAt);
  if (!Number.isFinite(last) || last <= 0) return true;
  return Number(now) - last >= POS_DISCOUNT_MIN_GAP_MS;
};

/**
 * The list to keep: `current` itself when `next` says the same, so a refresh that changed nothing
 * does not re-price the cart or redraw POS. `next` that is not a list keeps `current`.
 */
export const keepDiscountListIfSame = (current, next) => {
  if (!Array.isArray(next)) return current;
  if (!Array.isArray(current) || current.length !== next.length) return next;
  try {
    return JSON.stringify(current) === JSON.stringify(next) ? current : next;
  } catch {
    return next;
  }
};
