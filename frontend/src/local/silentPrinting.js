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
// ## What this cost, and what was done about it
//
// Kiosk printing does not choose a printer. It always uses the **Windows default**, and the
// assumption written here first -- that on a counter the default is the receipt printer -- was
// simply wrong on the owner's own laptop. The day the switch shipped (1.0.83, 10 Dec 2026) his
// receipts stopped appearing: *"thermal pr print b nhi ho rha"*. Nothing had failed. Every receipt
// was being printed, silently, to whatever Windows had set as default, with no dialog to catch it
// and no error to notice. Removing the dialog removed the only place a printer could be chosen.
//
// Setting the thermal printer as the Windows default fixes it, and that is still the best way to
// run a counter -- but an app whose printing works only when an outside setting happens to be
// right is not finished. So there is now a switch, `askForPrinter`, and the way out does not need
// the dialog back: a receipt that must ask goes out as a PDF through the system's PDF reader,
// which is exactly how an A4 bill already leaves the app. One path, already built, already tested.
//
// `--kiosk-printing` is a flag on the whole webview, set when the window is created, so it cannot
// be turned off per print or at run time. Routing through the PDF reader is what makes the choice
// possible without restarting the app, and it is why the switch takes effect immediately.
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

/** Where this device's receipts go. Per device, not per company: it is about one counter's printer. */
export const ASK_FOR_PRINTER_STORAGE_KEY = "froozerp.printing.askForPrinter";

/** The switch, as the counter reads it. */
export const ASK_FOR_PRINTER_LABEL = "Ask which printer each time";
export const ASK_FOR_PRINTER_HINT =
  "Off: a receipt prints on one press, to the printer Windows is set to use. On: every bill opens in"
  + " your PDF reader so you can pick the printer there.";

/**
 * Where one print goes.
 *
 *   WINDOW_SILENT  `window.print()` with kiosk printing on: straight to the Windows default.
 *   PDF_VIEWER     written as a PDF and handed to the system's PDF reader, which asks for a printer.
 *   WINDOW_DIALOG  `window.print()` without kiosk printing: the webview's own dialog.
 *
 * A browser build never has the kiosk switch, so it always keeps its own dialog -- and must, or
 * the one place it can choose a printer would be taken away for nothing.
 *
 * An A4 bill always asks, whatever the switch says: a counter whose default is the thermal printer
 * would otherwise push an A4 invoice onto the receipt roll with nothing to stop it.
 */
export const printRoute = ({ mode, askForPrinter = false, desktop = false } = {}) => {
  if (desktop !== true) return "WINDOW_DIALOG";
  if (goesThroughPdfViewer(mode)) return "PDF_VIEWER";
  return askForPrinter === true ? "PDF_VIEWER" : "WINDOW_SILENT";
};

/** True when this print will ask for a printer rather than go out on its own. */
export const printAsksForPrinter = (options) => printRoute(options) !== "WINDOW_SILENT";

/** What the person is told while the PDF is being made and handed over. */
export const PDF_VIEWER_PRINT_NOTE =
  "The A4 bill is opening in your PDF reader. Choose the printer there and press Print.";

/** The same, for a receipt sent that way because this device asks for a printer. */
export const RECEIPT_PDF_VIEWER_PRINT_NOTE =
  "The receipt is opening in your PDF reader. Choose the printer there and press Print.";

/** Whichever of the two notes this print has earned. */
export const pdfViewerPrintNote = (mode) =>
  (goesThroughPdfViewer(mode) ? PDF_VIEWER_PRINT_NOTE : RECEIPT_PDF_VIEWER_PRINT_NOTE);
