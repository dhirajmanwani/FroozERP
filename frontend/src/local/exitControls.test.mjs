import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { showSignInExitButton } from "./exitControls.js";

test("Close & Exit shows only when the screen lock has taken the window's own cross away", () => {
  assert.equal(showSignInExitButton({ shellHasKioskLock: true, fullscreenLockEnabled: true }), true);
  assert.equal(showSignInExitButton({ shellHasKioskLock: true, fullscreenLockEnabled: false }), false, "the cross closes the app");
  assert.equal(showSignInExitButton({ shellHasKioskLock: false, fullscreenLockEnabled: true }), false, "a browser or phone has no lock");
  assert.equal(showSignInExitButton(), false);
});

test("the sign-in screen draws Close & Exit through that rule", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const at = app.indexOf("login-close-exit-button\" disabled={loginBusy}");
  assert.ok(at > 0, "the sign-in Close & Exit button moved; this assertion is stale");
  const before = app.slice(at - 600, at);
  assert.match(before, /showSignInExitButton\(\{ shellHasKioskLock: SHELL_CAPABILITIES\.kioskLock, fullscreenLockEnabled: loginDeviceControlSettings\.fullscreen_lock_enabled \}\) && \(/);
  assert.doesNotMatch(app, /"Close FroozERP safely"/, "no helper line under a button that is not there");
});
