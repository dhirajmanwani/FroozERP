/**
 * When a sync cycle should refresh the screens, and when a save should start one.
 *
 * On a live counter the Owner saved a Stock Arrival and POS never showed it. Two causes:
 *
 * 1. The screens were refreshed after a sync only when the cycle had no error at all. A cycle whose
 *    *push* failed (one stuck local change) had still *pulled* the new lots into SQLite, and nothing
 *    redrew from them. `syncNow()` now reports `pullCompleted`; a completed pull is reason enough.
 * 2. An online purchase is written to the cloud, and the desktop's POS reads SQLite, which only
 *    learns of it at the next background cycle — up to a minute later. A desktop save now starts a
 *    sync straight away.
 *
 * 3. A bill made on a counter waited for that counter's next background cycle (up to a minute) before
 *    the cloud heard of it, and another computer pulls on its own minute after that, so the other
 *    computer's stock lagged by up to two minutes (owner, 8 Nov 2026: "proper clouding"). A desktop
 *    bill saved to this computer's SQLite now starts a sync straight away, not awaited.
 *
 * LOCAL_ONLY is untouched by all three: `runSyncNow` refuses there before any request, and `syncNow`
 * returns `pullCompleted: false` for it.
 */

/**
 * Whether a finished cycle definitely moved nothing at all -- so definitely that the screens can be
 * left alone (11 Dec 2026).
 *
 * Render suspended the shop's cloud for passing its 5 GB monthly bandwidth: 5.78 GB, of which
 * 3.93 GB was the backend's own traffic to the database. The cause was not the sync feed, which is
 * cursor- and LIMIT-bounded and costs almost nothing when there is nothing new. It was what ran
 * *after* every cycle: `refreshBusinessDataAfterSync` re-downloads the whole shop -- products,
 * sales, inventory, customers, accounts, returns, waste, expenses, settings, the lot -- and it was
 * gated only on "the cycle did not error". So a cycle that pulled zero changes refreshed everything
 * anyway, once a minute, all day, on every signed-in counter.
 *
 * The three counts are read as facts only when all three are present. Anything missing is UNKNOWN,
 * and unknown refreshes -- exactly as this did before the counts existed. That is deliberate and
 * load-bearing: the comment above records three live incidents where a screen did not redraw, and
 * a count that wrongly said zero would bring every one of them back. A counter that redraws when it
 * need not costs bandwidth; one that fails to redraw loses the owner's trust in his own stock.
 *
 * `bootstrapRecords` is counted too, because a reference bootstrap carries rows without any
 * `changes` entry, and `pushedChanges` because this counter's own bill must redraw after it is
 * acknowledged.
 */
export const syncMovedNothing = (status) => {
  if (!status) return false;
  // `typeof value === "number"` first, and only then finite: `Number("")` is 0 and finite, so a
  // blank would otherwise have counted as "nothing moved" and stopped the screens redrawing.
  const definite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const counts = [definite(status.pulledChanges), definite(status.bootstrapRecords), definite(status.pushedChanges)];
  if (counts.some((count) => count === null)) return false;
  return counts.every((count) => count === 0);
};

export const shouldRefreshAfterSync = (status) => Boolean(status)
  && (status.pullCompleted === true || !status.lastError)
  && !syncMovedNothing(status);

/**
 * Whether a purchase save should start an immediate sync: on the desktop, and only for a save that
 * went to the server (a queued offline save is already in SQLite, and syncs on its own cycle).
 */
export const shouldSyncAfterPurchaseSave = ({ tauriRuntime = false, queuedOffline = false } = {}) => Boolean(tauriRuntime) && !queuedOffline;

/**
 * Whether a POS bill should start an immediate sync: on the desktop, and only for a bill saved to
 * this computer's SQLite (`localSale`). A bill the browser POS wrote straight to the cloud is
 * already there.
 */
export const shouldSyncAfterLocalSale = ({ tauriRuntime = false, localSale = null } = {}) => Boolean(tauriRuntime) && Boolean(localSale);
