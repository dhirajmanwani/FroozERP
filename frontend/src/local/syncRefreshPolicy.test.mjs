import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { shouldRefreshAfterSync, shouldSyncAfterLocalSale, shouldSyncAfterPurchaseSave } from "./syncRefreshPolicy.js";

test("a completed pull refreshes the screens even when the push failed", () => {
  assert.equal(shouldRefreshAfterSync({ lastError: "push refused", pullCompleted: true }), true);
  assert.equal(shouldRefreshAfterSync({ lastError: "", pullCompleted: false }), true);
  assert.equal(shouldRefreshAfterSync({ lastError: "offline", pullCompleted: false }), false);
  assert.equal(shouldRefreshAfterSync(null), false);
});

test("only an online desktop save starts an immediate sync", () => {
  assert.equal(shouldSyncAfterPurchaseSave({ tauriRuntime: true }), true);
  assert.equal(shouldSyncAfterPurchaseSave({ tauriRuntime: false }), false);
  assert.equal(shouldSyncAfterPurchaseSave({ tauriRuntime: true, queuedOffline: true }), false);
});

test("App wires both, after the queued-offline branch has returned", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /if \(shouldRefreshAfterSync\(status\)\) await refreshBusinessDataAfterSync\(\);/);
  const save = app.slice(app.indexOf("const savePurchase = async"), app.indexOf("const loadInvoice = async"));
  const queuedReturn = save.indexOf("purchaseSavedMessage({ queuedOffline: true");
  const sync = save.indexOf("runSyncNow({ force: true })");
  assert.ok(queuedReturn > 0 && sync > queuedReturn, "the sync belongs to the online path only");
  assert.ok(sync < save.search(/showPurchaseNotice\(successNotice\(purchaseSavedMessage\(\{\s*completing/), "started before the success message, not awaited");
  assert.doesNotMatch(save.slice(sync - 20, sync), /await /);
});

test("a desktop bill saved to SQLite starts an immediate sync; nothing else does", () => {
  assert.equal(shouldSyncAfterLocalSale({ tauriRuntime: true, localSale: { id: "s1" } }), true);
  assert.equal(shouldSyncAfterLocalSale({ tauriRuntime: true, localSale: null }), false);
  assert.equal(shouldSyncAfterLocalSale({ tauriRuntime: false, localSale: { id: "s1" } }), false);
});

test("App starts that sync after the shelf is updated, without waiting for it", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("if (result?.localSale) {");
  const block = app.slice(start, app.indexOf("return;", start));
  const shelf = block.indexOf("setPosShelf(");
  const sync = block.indexOf("runSyncNow({ force: true })");
  assert.ok(shelf > 0 && sync > shelf, "the sync follows the shelf update");
  assert.match(block, /shouldSyncAfterLocalSale\(\{ tauriRuntime: isTauriRuntime\(\), localSale: result\.localSale \}\)/);
  assert.doesNotMatch(block.slice(sync - 20, sync), /await /);
});

test("a cycle that moved nothing leaves the screens alone, and anything unknown still refreshes", async () => {
  const { shouldRefreshAfterSync, syncMovedNothing } = await import("./syncRefreshPolicy.js");
  const moved = { pullCompleted: true, pulledChanges: 0, bootstrapRecords: 0, pushedChanges: 0 };

  // The cycle this exists for: nothing queued, nothing new, once a minute, all day. Before this it
  // re-downloaded the whole shop every time and Render suspended the cloud for the bandwidth.
  assert.equal(syncMovedNothing(moved), true);
  assert.equal(shouldRefreshAfterSync(moved), false, "nothing changed, so nothing needs redrawing");

  // Anything that actually moved still redraws -- each of the three on its own.
  assert.equal(shouldRefreshAfterSync({ ...moved, pulledChanges: 1 }), true, "a pulled change");
  assert.equal(shouldRefreshAfterSync({ ...moved, bootstrapRecords: 1 }), true, "a reference bootstrap carries rows with no changes entry");
  assert.equal(shouldRefreshAfterSync({ ...moved, pushedChanges: 1 }), true, "this counter's own bill, once acknowledged");

  // UNKNOWN IS NOT ZERO. The comment at the top of the module records three live incidents where a
  // screen did not redraw; a missing count must never be read as "nothing happened".
  for (const missing of ["pulledChanges", "bootstrapRecords", "pushedChanges"]) {
    for (const blank of [null, undefined, "", NaN, "many"]) {
      const status = { ...moved, [missing]: blank };
      assert.equal(syncMovedNothing(status), false, `${missing}=${String(blank)} is unknown, not zero`);
      assert.equal(shouldRefreshAfterSync(status), true, `${missing}=${String(blank)} must still refresh`);
    }
  }
  // A status from before these counts existed behaves exactly as it always did.
  assert.equal(shouldRefreshAfterSync({ pullCompleted: true }), true);
  assert.equal(shouldRefreshAfterSync({ lastError: "" }), true);
  assert.equal(syncMovedNothing(null), false);
  assert.equal(syncMovedNothing(undefined), false);

  // A cycle that moved nothing AND failed is still no refresh -- there is nothing to draw either way.
  assert.equal(shouldRefreshAfterSync({ ...moved, pullCompleted: false, lastError: "offline" }), false);
});

test("the sync reports what it moved, and the counts come from the phases themselves", async () => {
  const { readFileSync } = await import("node:fs");
  const sync = readFileSync(new URL("./syncService.js", import.meta.url), "utf8");
  // Reset to null at the start of every cycle: a leftover count from the last one would be read as
  // fact, and a zero standing in for a phase that never ran would stop the screens redrawing.
  assert.match(sync, /pulledChanges: null,\n\s*bootstrapRecords: null,\n\s*pushedChanges: null,/);
  // Counted from the answers, not inferred.
  assert.match(sync, /pulledChanges: \(response\.data\?\.changes \|\| \[\]\)\.length,/);
  assert.match(sync, /bootstrapRecords: \(response\.data\?\.reference_bootstrap\?\.records \|\| \[\]\)\.length,/);
  assert.match(sync, /pushedChanges: Number\(result\.acknowledgementCount \|\| 0\),/);
  // The ordinary cycle -- nothing queued -- must report a definite 0, or no saving ever happens:
  // that branch returns its status without assigning it, so the cycle reads the phases directly.
  assert.match(sync, /lastPushResult: "NO_PENDING_CHANGES", pushedChanges: 0/);
  assert.match(sync, /pushedChanges: Number\.isFinite\(Number\(pushStatus\?\.pushedChanges\)\) \? Number\(pushStatus\.pushedChanges\) : null,/);
  assert.match(sync, /return \{ \.\.\.lastStatus, pushedChanges: 0 \};/, "a browser has no outbox, so its push moved nothing");
});

test("App.jsx: the per-minute refresh no longer runs Report Center", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const refresh = app.slice(app.indexOf("const refreshBusinessDataAfterSync = async () => {"), app.indexOf("const results = await Promise.allSettled"));
  // `/reports/summary` is thirty queries in one request, and this list ran every minute all day --
  // about 23,000 report queries per counter per day for a screen nobody had open.
  assert.doesNotMatch(refresh, /^\s*loadReports,$/m, "loadReports must not be unconditional here");
  assert.match(refresh, /\.\.\.\(activeViewRef\.current\?\.startsWith\("reports"\) \? \[loadReports\] : \[\]\)/);
  // Report Center reloads on open and on every range change, so nothing is lost by the gate.
  assert.match(app, /loadReports/, "it is still called elsewhere");
});
