import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  DESKTOP_BROWSER_ARGS,
  KIOSK_PRINTING_ARG,
  WRY_DEFAULT_BROWSER_ARGS,
  goesThroughPdfViewer,
  keepsWryDefaults,
  pdfViewerPrintNote,
  printAsksForPrinter,
  printRoute,
  printsWithoutDialog,
} from "./silentPrinting.js";

const config = JSON.parse(fs.readFileSync(new URL("../../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const windows = config?.app?.windows || [];

test("the desktop window prints without a dialog", () => {
  assert.ok(windows.length > 0, "tauri.conf.json declares no window");
  for (const window of windows) {
    assert.equal(
      window.additionalBrowserArgs,
      DESKTOP_BROWSER_ARGS,
      `window "${window.title}" must carry exactly these browser arguments`,
    );
    assert.ok(printsWithoutDialog(window.additionalBrowserArgs));
  }
});

test("wry's own defaults are kept, because this field replaces them rather than adding to them", () => {
  // tauri-utils config.rs says so on the field itself. Setting only --kiosk-printing would switch
  // msWebOOUI, msPdfOOUI and msSmartScreenProtection back on without anyone noticing.
  for (const window of windows) {
    assert.ok(
      keepsWryDefaults(window.additionalBrowserArgs),
      `window "${window.title}" dropped wry's default --disable-features`,
    );
  }
  assert.equal(keepsWryDefaults(KIOSK_PRINTING_ARG), false);
  assert.equal(keepsWryDefaults(DESKTOP_BROWSER_ARGS), true);
});

test("the two readers judge arguments, not substrings", () => {
  assert.equal(printsWithoutDialog(""), false);
  assert.equal(printsWithoutDialog(null), false);
  assert.equal(printsWithoutDialog(WRY_DEFAULT_BROWSER_ARGS), false);
  assert.equal(printsWithoutDialog("--kiosk-printing-disabled"), false, "a longer argument is a different argument");
  assert.equal(printsWithoutDialog(`  ${KIOSK_PRINTING_ARG}   --something-else `), true, "stray spacing is still an argument list");
  assert.equal(keepsWryDefaults("--disable-features=msWebOOUI"), false, "a shorter feature list is not the default");
});

test("the receipt still prints from the same HTML, so no ESC/POS builder crept in", () => {
  // If a hand-built printer-byte receipt is ever added, this module's reasoning no longer holds and
  // the comment at the top of it has to be rewritten rather than quietly left behind.
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /window\.print\(\)/, "the receipt is printed by the webview, not composed as bytes");
});

test("an automatic print closes the bill window; a hand print does not", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const effect = app.slice(app.indexOf("if (!autoPrintMode || autoPrintedRef.current) return;"));
  const body = effect.slice(0, effect.indexOf("}, [autoPrintMode"));
  assert.match(body, /AUTO_PRINT_CLOSE_DELAY_MS/, "the second press is the window that stays up; it must close itself");
  assert.match(body, /onClose\?\.\(\)/);
  assert.match(body, /clearTimeout/, "a window closed by hand first must not be closed again by a stray timer");
  // The close lives inside the auto-print effect and nowhere else: `printWithMode` is also what the
  // Thermal and A4 buttons call, and closing there would shut the window on someone reprinting an
  // old bill from Customer Bills.
  const printWithMode = app.slice(app.indexOf("const printWithMode = (mode) => {"));
  assert.doesNotMatch(
    printWithMode.slice(0, printWithMode.indexOf("\n  };")),
    /onClose/,
    "printWithMode must not close anything; only the automatic print does",
  );
});

test("A4 leaves the app; everything else prints from this window", () => {
  assert.equal(goesThroughPdfViewer("A4"), true);
  assert.equal(goesThroughPdfViewer("a4"), true);
  assert.equal(goesThroughPdfViewer("  A4 "), true);
  assert.equal(goesThroughPdfViewer("THERMAL"), false);
  assert.equal(goesThroughPdfViewer("DEFAULT"), false);
  assert.equal(goesThroughPdfViewer(""), false);
  assert.equal(goesThroughPdfViewer(null), false);
});

test("every print is routed in one place, and only the desktop can print silently", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(
    app,
    /if \(printRoute\(\{ mode, askForPrinter, desktop: isDesktopShell\(\) \}\) === "PDF_VIEWER"\) \{\s*printViaPdfViewer\(mode\);/,
    "kiosk printing is a desktop switch; a browser build still gets its own dialog and must keep it",
  );
  assert.match(app, /stage_pdf_for_printing/, "the bill is written out before it is opened");
  // Opened by the shell in the same call that writes it, not by the frontend through the opener
  // plugin's command: that command checks a capability scope, and a permission with no scope
  // allows nothing, which refused every print with "try again".
  assert.doesNotMatch(app, /@tauri-apps\/plugin-opener/, "the frontend must not call the scoped command");
  // The thermal path must stay exactly as it was: that is the one press this all exists to protect.
  assert.match(app, /withDocumentTitle\(invoiceFileName\(\), \(\) => setTimeout\(\(\) => window\.print\(\), 100\)\)/);
});

test("where a print goes: silent, through the PDF reader, or the webview's own dialog", () => {
  // The counter as the owner asked for it: one press, straight out.
  assert.equal(printRoute({ mode: "THERMAL", desktop: true }), "WINDOW_SILENT");
  assert.equal(printRoute({ mode: "DEFAULT", desktop: true }), "WINDOW_SILENT");

  // An A4 bill always asks, switch or no switch: a counter whose Windows default is the thermal
  // printer would otherwise push an A4 invoice onto the receipt roll with nothing to stop it.
  assert.equal(printRoute({ mode: "A4", desktop: true }), "PDF_VIEWER");
  assert.equal(printRoute({ mode: "A4", askForPrinter: true, desktop: true }), "PDF_VIEWER");

  // The switch. This is the whole reason it exists: with kiosk printing on there is no dialog
  // anywhere, so a device whose Windows default is the wrong printer printed every receipt into
  // nothing. The PDF reader is the way back to a choice.
  assert.equal(printRoute({ mode: "THERMAL", askForPrinter: true, desktop: true }), "PDF_VIEWER");

  // A browser build never had the kiosk switch, so it keeps the dialog it already has -- taking it
  // away there would remove the one place it can choose a printer, for nothing.
  assert.equal(printRoute({ mode: "THERMAL", desktop: false }), "WINDOW_DIALOG");
  assert.equal(printRoute({ mode: "A4", desktop: false }), "WINDOW_DIALOG");
  assert.equal(printRoute({ mode: "THERMAL", askForPrinter: true }), "WINDOW_DIALOG");

  // Only a literal `true` is the desktop or the switch: a missing flag must never be read as one.
  assert.equal(printRoute({ mode: "THERMAL", desktop: "yes" }), "WINDOW_DIALOG");
  assert.equal(printRoute({ mode: "THERMAL", askForPrinter: "yes", desktop: true }), "WINDOW_SILENT");
  assert.equal(printRoute(), "WINDOW_DIALOG");
});

test("printAsksForPrinter is the one question the UI needs to ask", () => {
  assert.equal(printAsksForPrinter({ mode: "THERMAL", desktop: true }), false);
  assert.equal(printAsksForPrinter({ mode: "THERMAL", askForPrinter: true, desktop: true }), true);
  assert.equal(printAsksForPrinter({ mode: "A4", desktop: true }), true);
  assert.equal(printAsksForPrinter({ mode: "THERMAL", desktop: false }), true);
});

test("the note names what is opening, so a receipt is not announced as an A4 bill", () => {
  assert.match(pdfViewerPrintNote("A4"), /A4 bill/);
  assert.match(pdfViewerPrintNote("THERMAL"), /receipt/);
  assert.match(pdfViewerPrintNote(""), /receipt/);
  for (const mode of ["A4", "THERMAL"]) {
    assert.match(pdfViewerPrintNote(mode), /Choose the printer there and press Print\./);
  }
});

test("App.jsx: the switch is remembered per device, and a PDF-reader print is not closed under", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /localStorage\.getItem\(ASK_FOR_PRINTER_STORAGE_KEY\) === "1"/, "read per device");
  assert.match(app, /rememberAskForPrinter\(event\.target\.checked\)/, "and written when it is changed");
  // Both accessors are wrapped: a counter with storage switched off must still print.
  for (const fn of ["readAskForPrinter", "rememberAskForPrinter"]) {
    const body = app.slice(app.indexOf(`const ${fn} =`), app.indexOf("};", app.indexOf(`const ${fn} =`)));
    assert.match(body, /try \{/, `${fn} must not throw where localStorage is blocked`);
    assert.match(body, /catch/, `${fn} must not throw where localStorage is blocked`);
  }
  // The auto-close timer builds the PDF from this bill's own DOM, so it must not run on that path:
  // the window would take the page away mid-export and the print would fail instead of asking.
  assert.match(
    app,
    /=== "PDF_VIEWER"\) return undefined;\s*const closeTimer = window\.setTimeout\(\(\) => onClose\?\.\(\), AUTO_PRINT_CLOSE_DELAY_MS\)/,
    "an automatic print through the PDF reader keeps its window",
  );
});
