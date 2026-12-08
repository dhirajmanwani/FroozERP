import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  CLOUD_HEALTH_CLIENT_TIMEOUT_MS,
  CLOUD_HEALTH_GATEWAY_TIMEOUT_MS,
  clientOutlastsGateway,
} from "./cloudProbeTimeouts.js";

const appSource = await readFile(new URL("../App.jsx", import.meta.url), "utf8");
const gatewaySource = await readFile(new URL("../../../backend/desktopGateway.js", import.meta.url), "utf8");

test("the app waits longer than the gateway it is asking", () => {
  // The whole bug of 2026-12-08 in one assertion. The app allowed 5000 ms (4000 at sign-in) for a
  // gateway that allowed 8000 ms on the cloud, so on a cold database the gateway got a good answer
  // and the app had already called the cloud unreachable.
  assert.ok(CLOUD_HEALTH_CLIENT_TIMEOUT_MS > CLOUD_HEALTH_GATEWAY_TIMEOUT_MS);
  assert.equal(clientOutlastsGateway(), true);
});

test("the rule refuses the shape that caused it", () => {
  assert.equal(clientOutlastsGateway(5000, 8000), false);
  assert.equal(clientOutlastsGateway(4000, 8000), false);
  assert.equal(clientOutlastsGateway(3500, 8000), false);
  assert.equal(clientOutlastsGateway(8000, 8000), false, "equal is not longer");
  assert.equal(clientOutlastsGateway(12000, 8000), true);
});

test("an unusable number is never treated as long enough", () => {
  // `undefined` is not in this list on purpose: it means "use the configured value", which is the
  // whole point of the defaults. Everything else is a number that cannot be compared, and a
  // comparison that cannot be made must not come back "yes, long enough".
  for (const value of [null, NaN, Infinity, -Infinity, "12000"]) {
    assert.equal(clientOutlastsGateway(value, 8000), false, `${String(value)} was accepted`);
  }
  assert.equal(clientOutlastsGateway(undefined, 8000), true, "undefined must fall back to the configured client timeout");
});

test("the gateway's real timeout is the number this module claims it is", () => {
  // Two files, one fact. If someone retunes the gateway, this fails rather than the shop finding
  // out on a cold morning.
  assert.match(
    gatewaySource,
    new RegExp(`/api/health\`, \\{ signal: AbortSignal\\.timeout\\(${CLOUD_HEALTH_GATEWAY_TIMEOUT_MS}\\) \\}`),
    "backend/desktopGateway.js no longer waits what cloudProbeTimeouts.js says it waits",
  );
});

test("no cloud-health call site can undercut the floor", () => {
  // The floor is clamped in one place rather than defaulted at each caller, because the two call
  // sites that mattered -- "Retry Failed" (4000) and "Check connection" (3500) -- both passed
  // their own shorter number, and both are pressed exactly when the cloud looks wrong.
  assert.match(
    appSource,
    /checkCloudBackendHealth\(reason, Math\.max\(options\.timeoutMs \|\| 0, CLOUD_HEALTH_CLIENT_TIMEOUT_MS\)\)/,
    "the cloud leg must clamp, not default",
  );
  assert.doesNotMatch(
    appSource,
    /checkCloudBackendHealth\([^)]*\|\|\s*\d+\s*\)/,
    "a bare numeric fallback here is a caller able to undercut the gateway again",
  );
});

test("sign-in no longer has the shortest wait in the app", () => {
  const login = appSource.slice(appSource.indexOf('performConnectivityCheck("login"') - 400, appSource.indexOf('performConnectivityCheck("login"') + 200);
  assert.match(login, /CLOUD_HEALTH_CLIENT_TIMEOUT_MS/);
  assert.doesNotMatch(login, /timeoutMs: 4000/);
});
