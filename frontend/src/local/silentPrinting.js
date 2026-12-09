// Printing a receipt without the Windows print dialog.
//
// ## The complaint
//
// "bill receipt print krne k 3 steps ho rhe he ... print bill krne k baad b usk aage do steps he."
// Checkout, then the Windows print dialog (choose a printer, press Print), then close the bill.
// Three presses for every receipt, all day.
//
// ## Why this is a browser switch and not application code
//
// The dialog is not the app's. `window.print()` hands the page to the webview, and the webview
// opens its own dialog; nothing in React can suppress it. WebView2 is Chromium, and Chromium's
// `--kiosk-printing` switch makes `window.print()` print straight to the **system default
// printer** with no dialog at all. Tauri passes browser arguments through
// `app.windows[].additionalBrowserArgs`, so the whole fix is that one string -- and the receipt
// still prints from exactly the same HTML it prints from today, which is why this was chosen over
// composing ESC/POS bytes for the printer: a hand-built receipt would have had to re-create the
// layout, the shop header and the UPI QR, and would have differed by printer model.
//
// ## The trap this module exists to hold
//
// wry passes `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection` by default, and
// `additionalBrowserArgs` **replaces** that default rather than adding to it (tauri-utils
// `config.rs`, on the field itself). Setting only `--kiosk-printing` would silently switch those
// three WebView2 components back on. So the string is kept here, whole, with a test that reads
// `src-tauri/tauri.conf.json` and fails if the two ever drift or if the defaults are dropped.
//
// ## What this deliberately does not do
//
// It does not choose a printer. Kiosk printing always uses the system default, which on a counter
// is the receipt printer. Anything else printed from the app -- an A4 invoice, a report -- also
// goes there silently, with no dialog to catch it. That is the cost of the switch, and it is a
// setting on the shop's Windows, not something this code can narrow.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

/** What wry passes when `additionalBrowserArgs` is unset. Replacing it is the documented trap. */
export const WRY_DEFAULT_BROWSER_ARGS = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/** Chromium's switch for printing to the default printer with no dialog. */
export const KIOSK_PRINTING_ARG = "--kiosk-printing";

/** The complete string `tauri.conf.json` must carry: wry's own defaults, then kiosk printing. */
export const DESKTOP_BROWSER_ARGS = `${WRY_DEFAULT_BROWSER_ARGS} ${KIOSK_PRINTING_ARG}`;

const argList = (value) => String(value ?? "").trim().split(/\s+/).filter(Boolean);

/** True when these arguments still carry every component wry disables by default. */
export const keepsWryDefaults = (args) => argList(args).includes(WRY_DEFAULT_BROWSER_ARGS);

/** True when these arguments make `window.print()` skip the dialog. */
export const printsWithoutDialog = (args) => argList(args).includes(KIOSK_PRINTING_ARG);

/**
 * How long the bill window stays up after an automatic print before closing itself.
 *
 * The second of the owner's three presses: with the dialog gone, the window that remains is pure
 * ceremony between one customer and the next. It closes itself -- but not instantly. `window.print()`
 * renders from the live DOM, and tearing that DOM down in the same tick has no reason to be safe.
 * The wait is long enough for the webview to have taken the page and short enough that nobody
 * reaches for the mouse.
 *
 * Only an *automatic* print closes the window. A bill opened from Customer Bills and printed by
 * hand stays open, because there the window is what the person came for.
 */
export const AUTO_PRINT_CLOSE_DELAY_MS = 1500;

/**
 * Which prints go straight out, and which go through the system's PDF viewer.
 *
 * `--kiosk-printing` is a switch on the whole webview, not a choice per print: once it is on,
 * every `window.print()` in the app goes to the Windows default printer with no dialog. For a
 * receipt that is the whole point. For an A4 invoice it is a trap -- on a counter whose default
 * printer is the thermal one, an A4 bill comes out on the receipt roll and nothing stops it.
 *
 * The owner's answer when asked was "A-4 wala chunne k liye puche". So A4 leaves the app instead:
 * it is written as a PDF and handed to whatever Windows opens PDFs with, and the printer is chosen
 * in that program's own print dialog. The app keeps no printer list of its own -- a second list of
 * printers to pick from, maintained here, would drift from the one Windows already has.
 *
 * Thermal stays inside the app, printing the same HTML it always did.
 */
export const goesThroughPdfViewer = (mode) => String(mode ?? "").trim().toUpperCase() === "A4";

/** What the person is told while the PDF is being made and handed over. */
export const PDF_VIEWER_PRINT_NOTE =
  "The A4 bill is opening in your PDF reader. Choose the printer there and press Print.";
