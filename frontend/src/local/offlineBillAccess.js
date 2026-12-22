/**
 * Opening and printing a saved bill when the server cannot be reached.
 *
 * 21 Dec 2026, the owner: "agar offline ho jata he app, tb b sale history ko view krk print kr
 * ske, haan change ya edit nhi hona chahiye pr view aur print wala hissa toh chlna chahiye."
 *
 * Two separate failures were behind that:
 *
 * 1. **A bill was only read from this computer when the app already knew it was offline.** The
 *    desktop reads SQLite when `offlineMode` is set or the id starts with `invoice-`/`pos-invoice-`
 *    (the counter's own bill). A bill opened from Sales History carries the CLOUD's id, and in
 *    ordinary Auto mode with the internet down the app has not yet decided it is offline -- so the
 *    request went to the server, failed, and the bill said "could not be opened" while sitting on
 *    the machine.
 * 2. **Sales History itself came from the server** unless the app was in offline or LOCAL_ONLY
 *    mode, so the list was empty-with-an-error for the same reason.
 *
 * The rule here: when the server could not be REACHED, this computer answers for viewing and
 * printing. When the server ANSWERED and refused (401, 403, 404, 409), its answer stands -- a
 * refusal must never be dressed up as an offline fallback. Changing a bill is not part of this:
 * edit and cancel still need the server, as they always have.
 */

/** Ids this computer certainly owns: a bill made at this counter. */
export const isLocalBillId = (saleId) => {
  const id = String(saleId || "");
  return id.startsWith("invoice-") || id.startsWith("pos-invoice-");
};

/** The existing rule: read this bill from SQLite before trying the server at all. */
export const shouldReadBillFromThisComputer = ({ tauriRuntime = false, offlineMode = false, saleId = "" } = {}) =>
  Boolean(tauriRuntime) && (Boolean(offlineMode) || isLocalBillId(saleId));

/**
 * Whether a failed request means the server could not be reached, as opposed to answering.
 *
 * An axios error with no `response` never reached anybody. A 502/503/504 came from something in
 * front of the server, and a 5xx is a server that cannot serve this read -- in both cases this
 * computer's own copy is the better answer than an error. Every other status is the server's own
 * word on the request and is left to stand.
 */
export const cloudWasUnreachable = (error) => {
  if (!error || typeof error !== "object") return false;
  const status = Number(error.response?.status ?? error.status ?? Number.NaN);
  if (Number.isFinite(status) && status > 0) return status >= 500;
  // No status at all: a network failure, a timeout, or an aborted connection.
  return true;
};

/** After the server failed, whether to try this computer's copy of the bill. */
export const shouldFallBackToThisComputer = ({ tauriRuntime = false, error = null } = {}) =>
  Boolean(tauriRuntime) && cloudWasUnreachable(error);

/** Shown inside the bill window (screen only) when the copy on show came from this computer. */
export const LOCAL_BILL_COPY_NOTE =
  "The server could not be reached, so this bill is being read from this computer. You can view and print it. Editing and cancelling need the internet.";

/**
 * The message when neither the server nor this computer could produce the bill. The server's
 * failure is what the person acts on; this computer's is added so a half-built profile is not
 * mistaken for a network problem.
 */
export const billOpenFailureMessage = ({ cloudMessage = "", localMessage = "" } = {}) => {
  const cloud = String(cloudMessage || "").trim() || "The bill could not be loaded. Nothing was changed; try again.";
  const local = String(localMessage || "").trim();
  if (!local) return cloud;
  return `${cloud} This computer's own copy could not be read either: ${local}`;
};

/**
 * Whether Sales History should be rebuilt from this computer's bills after the server's report
 * load failed. Only on the desktop, and only when nothing was reached.
 */
export const shouldFallBackToLocalSalesHistory = ({ tauriRuntime = false, summaryFailure = null } = {}) => {
  if (!tauriRuntime || !summaryFailure) return false;
  return cloudWasUnreachable(summaryFailure.error || summaryFailure);
};

/** Shown above Sales History when its rows came from this computer instead of the server. */
export const LOCAL_SALES_HISTORY_NOTE =
  "The server could not be reached, so Sales History is being read from this computer. These are this computer's own bills; bills made on another counter that have not reached here yet are missing. You can view and print them. Editing and cancelling need the internet.";
