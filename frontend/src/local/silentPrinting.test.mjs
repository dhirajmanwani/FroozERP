import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  DESKTOP_BROWSER_ARGS,
  KIOSK_PRINTING_ARG,
  WRY_DEFAULT_BROWSER_ARGS,
  keepsWryDefaults,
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
