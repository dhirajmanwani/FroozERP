/**
 * Leaving POS while a bill is being saved.
 *
 * Bills no longer need a question: since 5 Dec 2026 leaving POS for another module parks every bill
 * and brings it back on return (local/posTabs.js, parkPosTabs). The owner: "pos he agar billing
 * chalu he aur module change krta hu toh b vo pos pr vo bill ka section on hi rhna chahiye". (On
 * 24 Oct 2026 he had chosen a question over parking; this replaces it.)
 *
 * One moment still asks: a bill in the middle of being saved. Leaving then would close the screen
 * that says whether it saved, so the sidebar, Ctrl K, an Alt key or the Back button ask first.
 *
 * The question is an in-app dialog, never a browser box.
 */

export const POS_VIEW = "sales";

export const POS_LEAVE_PROMPT = Object.freeze({
  title: "Bill is still saving",
  message: "Wait a moment for this bill to finish saving. Your other bills stay on POS.",
  stay: "Wait",
  leave: "Leave anyway",
});

/**
 * True when going from `activeView` to `nextView` would leave POS while a bill is being saved.
 * `nextView` may be null for "somewhere else" (the Back and Forward buttons). Bills on the counter
 * never ask: they are parked and come back.
 */
export const shouldConfirmLeavingPos = ({ activeView, nextView = null, saving = false } = {}) => {
  if (activeView !== POS_VIEW) return false;
  if (nextView === POS_VIEW) return false;
  return saving === true;
};
