import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { POS_LEAVE_PROMPT, shouldConfirmLeavingPos } from "./posLeaveGuard.js";

const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");

test("bills on the counter never ask (they are parked); only a bill being saved does", () => {
  assert.equal(shouldConfirmLeavingPos({ activeView: "sales", nextView: "customers", cartLines: 3 }), false, "bills stay on POS");
  assert.equal(shouldConfirmLeavingPos({ activeView: "sales", nextView: "customers", saving: true }), true);
  assert.equal(shouldConfirmLeavingPos({ activeView: "sales", nextView: null, saving: true }), true, "Back/Forward lead somewhere else");
  assert.equal(shouldConfirmLeavingPos({ activeView: "sales", nextView: "sales", saving: true }), false, "refreshing POS is not leaving it");
  assert.equal(shouldConfirmLeavingPos({ activeView: "orders", nextView: "customers", saving: true }), false);
  assert.equal(shouldConfirmLeavingPos({}), false);
});

test("the question says the bill is saving, with Wait and Leave anyway", () => {
  assert.equal(POS_LEAVE_PROMPT.title, "Bill is still saving");
  assert.equal(POS_LEAVE_PROMPT.stay, "Wait");
  assert.equal(POS_LEAVE_PROMPT.leave, "Leave anyway");
});

test("navigate asks before it does anything else, and only an answered dialog skips the question", () => {
  // Back/Forward also skips it (`fromHistory`): the top bar's arrows asked before the page moved,
  // and the popstate that follows now runs navigate so the screen's loaders run.
  const start = app.indexOf("const navigate = async (view, { posLeaveConfirmed = false, fromHistory = false } = {}) => {");
  assert.ok(start > 0, "navigate takes the confirmation flag");
  const head = app.slice(start, start + 1200);
  assert.match(head, /if \(!posLeaveConfirmed && !fromHistory && shouldConfirmLeavingPos\(\{ activeView, nextView: view, saving: posWork\.saving \}\)\) \{/);
  assert.ok(head.indexOf("shouldConfirmLeavingPos(") < head.indexOf("hasModuleAccess(view)"), "asked first");
  assert.match(app, /navigateRef\.current\?\.\(target\.view, \{ posLeaveConfirmed: true \}\)/);
});

test("the Back and Forward buttons ask too, and the dialog is in-app, never a browser box", () => {
  assert.match(app, /setPosLeavePrompt\(\{ history: "back" \}\) : window\.history\.back\(\)/);
  assert.match(app, /setPosLeavePrompt\(\{ history: "forward" \}\) : window\.history\.forward\(\)/);
  const start = app.indexOf("function PosLeaveDialog(");
  assert.ok(start > 0);
  const body = app.slice(start, app.indexOf("\n}\n", start));
  assert.match(body, /POS_LEAVE_PROMPT\.title/);
  assert.match(body, /autoFocus className="primary-button" type="button" onClick=\{onStay\}/, "Stay is the default");
  assert.doesNotMatch(body, /window\.confirm|alert\(/);
});
