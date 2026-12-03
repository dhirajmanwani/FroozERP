import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatShortcut, navigationRegistry } from "./appNavigation.js";
import { SHORTCUT_SHEET_STATUS, buildShortcutSheet, isAddWeightKey, isProductSearchKey, isShortcutSheetChord } from "./keyboardShortcuts.js";

/**
 * The one list of shortcuts a person reads. Half of this proves the list matches the registry the
 * keys resolve against; the other half reads `App.jsx` to prove the keys the list names by hand
 * (Ctrl K, Ctrl /, Esc, F2-F4) are still handled there.
 */

const app = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "App.jsx"),
  "utf8",
);
const css = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "App.css"),
  "utf8",
);

const allIds = navigationRegistry.map((item) => item.id);
const group = (sheet, id) => sheet.groups.find((entry) => entry.id === id);

test("every screen is listed once, with the key that opens it", () => {
  const sheet = buildShortcutSheet({ visibleModuleIds: allIds });
  const screens = group(sheet, "screens").rows;
  assert.equal(sheet.status, SHORTCUT_SHEET_STATUS.READY);
  assert.equal(screens.length, navigationRegistry.length);
  for (const item of navigationRegistry) {
    const row = screens.find((entry) => entry.moduleId === item.id);
    assert.ok(row, `${item.label} is missing from the list`);
    assert.equal(row.keys, formatShortcut(item.shortcut));
    assert.equal(row.label, item.label);
  }
});

test("screens are listed in number-row order, then letters", () => {
  const keys = group(buildShortcutSheet({ visibleModuleIds: allIds }), "screens").rows.map((row) => row.keys);
  assert.deepEqual(keys.slice(0, 10), ["Alt 1", "Alt 2", "Alt 3", "Alt 4", "Alt 5", "Alt 6", "Alt 7", "Alt 8", "Alt 9", "Alt 0"]);
  const letters = keys.slice(10);
  assert.deepEqual(letters, [...letters].sort());
});

test("a screen the sidebar hides is left out of the list too", () => {
  const sheet = buildShortcutSheet({ visibleModuleIds: ["dashboard", "sales", "products"] });
  assert.deepEqual(group(sheet, "screens").rows.map((row) => row.moduleId), ["sales", "products", "dashboard"]);
});

test("the POS keys are listed only for somebody who can open POS Billing", () => {
  assert.ok(group(buildShortcutSheet({ visibleModuleIds: ["sales"] }), "pos"));
  assert.equal(group(buildShortcutSheet({ visibleModuleIds: ["reports"] }), "pos"), undefined);
});

test("an unreadable permission list shows every screen rather than none", () => {
  // Hiding all of them would read as "this app has no shortcuts" — an error rendered as zero.
  for (const visibleModuleIds of [undefined, null, "sales"]) {
    const sheet = buildShortcutSheet({ visibleModuleIds });
    assert.equal(group(sheet, "screens").rows.length, navigationRegistry.length);
  }
});

test("nobody-can-open-anything is a named state, not an empty list", () => {
  const sheet = buildShortcutSheet({ visibleModuleIds: [] });
  assert.equal(sheet.status, SHORTCUT_SHEET_STATUS.NO_SCREENS);
  assert.match(app, /sheet\.status === SHORTCUT_SHEET_STATUS\.NO_SCREENS/, "the sheet must say so on screen");
});

test("Ctrl / opens the list, and nothing near it does", () => {
  const base = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, code: "Slash", key: "/" };
  assert.equal(isShortcutSheetChord(base), true);
  assert.equal(isShortcutSheetChord({ ...base, ctrlKey: false, metaKey: true }), true);
  assert.equal(isShortcutSheetChord({ ...base, code: "NumpadDivide" }), true);
  assert.equal(isShortcutSheetChord({ ...base, code: "", key: "/" }), true);
  assert.equal(isShortcutSheetChord({ ...base, ctrlKey: false }), false, "a bare / is typed into notes");
  assert.equal(isShortcutSheetChord({ ...base, altKey: true }), false, "Ctrl+Alt is AltGr");
  assert.equal(isShortcutSheetChord({ ...base, shiftKey: true }), false);
  assert.equal(isShortcutSheetChord({ ...base, isComposing: true }), false);
  assert.equal(isShortcutSheetChord({ ...base, code: "KeyK", key: "k" }), false);
  assert.equal(isShortcutSheetChord(null), false);
});

test("the keys the list names by hand are still handled in App.jsx", () => {
  assert.match(app, /\(event\.ctrlKey \|\| event\.metaKey\) && event\.key\.toLowerCase\(\) === "k"/, "Ctrl K");
  assert.match(app, /if \(isShortcutSheetChord\(event\)\)/, "Ctrl /");
  assert.match(app, /event\.key === "Escape"\) \{\s*setFrostDrawerOpen\(false\);\s*setCommandPaletteOpen\(false\);\s*setShortcutSheetOpen\(false\);/, "Esc closes all three");
  for (const key of ["F2", "F3", "F4", "F6"]) {
    assert.match(app, new RegExp(`event\\.key === "${key}"`), `${key} inside POS Billing`);
  }
  assert.match(app, /effectiveQuantityMode === "SCALE" && isAddWeightKey\(event\)/, "F8 / numpad + inside POS Billing");
});

test("the ` key goes to the POS product search, only as a bare key and never mid-IME", () => {
  const base = { code: "Backquote", key: "`", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  assert.equal(isProductSearchKey(base), true);
  assert.equal(isProductSearchKey({ ...base, key: "ё" }), true, "the physical key, whatever the layout types there");
  assert.equal(isProductSearchKey({ ...base, code: "" }), true, "a keyboard that sends no code");
  assert.equal(isProductSearchKey({ ...base, shiftKey: true, key: "~" }), false, "Shift ` is ~");
  assert.equal(isProductSearchKey({ ...base, ctrlKey: true }), false);
  assert.equal(isProductSearchKey({ ...base, altKey: true }), false);
  assert.equal(isProductSearchKey({ ...base, isComposing: true }), false);
  assert.equal(isProductSearchKey({ ...base, keyCode: 229 }), false);
  assert.equal(isProductSearchKey({ ...base, code: "Digit1", key: "1" }), false);
  assert.equal(isProductSearchKey(null), false);
  const sheet = buildShortcutSheet({ visibleModuleIds: ["sales"] });
  const pos = sheet.groups.find((group) => group.id === "pos");
  assert.match(pos.rows[0].keys, /^` or F2$/);
  const start = app.indexOf("function PosBilling(");
  const posSource = app.slice(start, app.indexOf("\nfunction PosLeaveDialog(", start));
  assert.match(posSource, /if \(event\.key === "F2" \|\| isProductSearchKey\(event\)\) \{\s*event\.preventDefault\(\);\s*searchRef\.current\?\.focus\(\);\s*searchRef\.current\?\.select\?\.\(\);/);
});

test("the list is reachable from the top bar and lists what the sidebar shows", () => {
  assert.match(app, /aria-label="Keyboard shortcuts"\s+aria-pressed=\{shortcutSheetOpen\}/);
  assert.match(app, /buildShortcutSheet\(\{ visibleModuleIds: visibleNavigationItems\.map\(\(\[view\]\) => view\) \}\)/);
  assert.match(app, /\{visibleNavigationItems\.map\(\(\[view, label\]\) =>/, "the sidebar draws from the same list");
});

test("the list is not a dialog, so the Alt keys still work while it is open", () => {
  const start = app.indexOf("function ShortcutSheet(");
  const body = app.slice(start, app.indexOf("\n}\n", start));
  assert.doesNotMatch(body, /role="dialog"|aria-modal|modal-backdrop/);
});

test("the top bar stays on screen while the page scrolls, and sticky panels start below it", () => {
  const topbar = css.match(/\n\.topbar \{([^}]*)\}/);
  assert.ok(topbar);
  assert.match(topbar[1], /position: sticky;/);
  assert.match(topbar[1], /top: 0;/);
  assert.match(css, /\.checkout-card \{[^}]*top: calc\(var\(--topbar-height, 0px\) \+ 18px\);/);
  assert.match(css, /\.sticky-report-filters \{[^}]*top: calc\(var\(--topbar-height, 0px\) \+ 10px\);/);
});

test("POS F-keys are heard on the window, so they work again after a bill or \"Not yet\"", () => {
  const start = app.indexOf("function PosBilling(");
  const pos = app.slice(start, app.indexOf("\nfunction PosLeaveDialog(", start));
  assert.match(pos, /window\.addEventListener\("keydown", onKeyDown\)/);
  assert.match(pos, /if \(event\.defaultPrevented \|\| shortcutsPaused\) return;/);
  assert.match(pos, /if \(paymentConfirm \|\| discountApproval \|\| comboAsk \|\| lotSelectorProduct\) return;/);
  assert.doesNotMatch(pos, /<section className="pos-layout" onKeyDown=/);
});

test("the invoice closes on Escape and takes focus when it opens", () => {
  const start = app.indexOf("function InvoiceModal(");
  const body = app.slice(start, app.indexOf("function PurchaseSummary(", start));
  assert.match(body, /event\.key === "Escape" && !pdfPreview && !whatsappOpen/);
  assert.match(body, /invoiceSectionRef\.current\?\.focus\(\)/);
});

test("the shortcut list names F6 and calls F4 what it does", () => {
  const sheet = buildShortcutSheet({ visibleModuleIds: ["sales"] });
  const rows = JSON.stringify(sheet);
  assert.match(rows, /"keys":"F6"/);
  // One checkout since 22 Nov 2026: F4 is Checkout, and printing follows the Auto print setting.
  assert.match(rows, /"keys":"F4","label":"Checkout \(prints too when Auto print is on\)"/);
  assert.doesNotMatch(rows, /Checkout & Print/);
});

test("F8 or the number pad's + adds a crate's weight; the main keyboard's + and F7 do not", () => {
  assert.equal(isAddWeightKey({ key: "F8", code: "F8" }), true);
  assert.equal(isAddWeightKey({ key: "+", code: "NumpadAdd" }), true);
  assert.equal(isAddWeightKey({ key: "+", code: "Equal", shiftKey: true }), false, "Shift = is typed into boxes");
  assert.equal(isAddWeightKey({ key: "F7", code: "F7" }), false, "F7 asks about caret browsing in Edge");
  assert.equal(isAddWeightKey({ key: "F8", code: "F8", ctrlKey: true }), false);
  assert.equal(isAddWeightKey({ key: "+", code: "NumpadAdd", isComposing: true }), false);
  assert.equal(isAddWeightKey(null), false);
});
