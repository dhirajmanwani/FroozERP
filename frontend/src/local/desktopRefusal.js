/**
 * What this computer said when it refused a write, in the words it used.
 *
 * A write that the desktop app handles itself -- a bill, an edit, a cancellation -- never goes
 * near the server, so it never comes back with `error.response`. Every screen reads refusals out
 * of `error.response.data.message`, so the one sentence that says what went wrong ("Selected lot
 * does not have enough local stock for Apples") was dropped on the floor and the operator was
 * shown the catch-all instead: "The bill was not updated. Nothing was changed; try again." Trying
 * again does the same thing, and nothing on the screen ever says why -- the failure looked like
 * nothing at all, which is the one thing a failure must never look like.
 *
 * `invokeLocal` tags every such error as it leaves, so a screen can tell "this computer refused
 * it, and here is what it said" from "the server answered" and from "there was no answer".
 */

const refusalText = (error) => {
  // Tauri rejects with the `Err(String)` the Rust side returned -- a bare string, not an Error.
  if (typeof error === "string") return error.trim();
  const message = error?.message ?? error?.error ?? "";
  return typeof message === "string" ? message.trim() : "";
};

/**
 * The error a local command rejected with, as an Error carrying its own words. Called on the way
 * out of the bridge so that no caller has to know a refusal can arrive as a bare string.
 */
export const asDesktopRefusal = (error, command = "") => {
  const text = refusalText(error);
  const wrapped = error instanceof Error
    ? error
    : new Error(text || `This computer could not complete ${command || "the request"}.`);
  if (!(error instanceof Error) && error !== undefined && error !== null) wrapped.cause = error;
  wrapped.desktopRefusal = text || wrapped.message;
  return wrapped;
};

/**
 * This computer's own refusal, ready to show, or "" when the error did not come from it -- in
 * which case the caller's server handling applies, unchanged.
 */
export const desktopRefusalMessage = (error) => {
  const text = String(error?.desktopRefusal || "").trim();
  if (!text) return "";
  return /[.!?]$/.test(text) ? text : `${text}.`;
};
