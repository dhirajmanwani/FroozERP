"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { forwardedCloudAuthHeaders, carriesSessionCredential } = require("./cloudRelayAuth");

test("a held token becomes a bearer credential the cloud can verify", () => {
  const headers = forwardedCloudAuthHeaders({ sessionToken: "tok-123", userId: 1, deviceId: "FZDEV-A" });
  assert.equal(headers.authorization, "Bearer tok-123");
  assert.equal(headers["x-user-id"], "1");
  assert.equal(headers["x-device-id"], "FZDEV-A");
  assert.ok(carriesSessionCredential(headers));
});

test("an absent field is omitted, never sent empty", () => {
  const headers = forwardedCloudAuthHeaders({ sessionToken: "", userId: "", deviceId: "  " });
  assert.deepEqual(headers, {});
  assert.equal(carriesSessionCredential(headers), false);
  // "Bearer " with nothing after it is a malformed credential, not an anonymous call.
  assert.equal(
    Object.hasOwn(forwardedCloudAuthHeaders({ sessionToken: "   ", userId: 7 }), "authorization"),
    false,
  );
});

test("no input at all is an anonymous call, not a crash", () => {
  assert.deepEqual(forwardedCloudAuthHeaders(), {});
  assert.deepEqual(forwardedCloudAuthHeaders(undefined), {});
  assert.equal(carriesSessionCredential(), false);
  assert.equal(carriesSessionCredential({ authorization: "Basic abc" }), false);
});

/*
 * The regression this file exists for. Each entry is a desktop relay route in server.js that calls
 * a cloud route sitting behind `requireAuth`. A relay that builds its cloud request without the
 * caller's token reaches the cloud anonymously and is answered 401 AUTH_SESSION_REQUIRED on every
 * single call -- which is what `POST /api/sync/register-device` did in the shop's cloud log on
 * 2026-12-09, seconds after a successful sign-in.
 *
 * Asserted against the source text rather than by driving express, because the defect is an
 * *omission*: a handler that forgets the headers still answers 200 locally (the local route turns
 * the cloud's 401 into its own error body), so nothing short of reading the call itself catches it.
 */
const RELAYS = [
  { local: 'app.post("/api/cloud/device/register"', cloud: "/api/sync/register-device" },
  { local: 'app.get("/api/cloud/device/status"', cloud: "/api/device/identity" },
  { local: 'app.post("/api/cloud/device/approve"', cloud: "/settings/devices/" },
];

const serverSource = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

const handlerBody = (marker) => {
  const start = serverSource.indexOf(marker);
  assert.notEqual(start, -1, `${marker} is no longer in server.js; update this test with the route`);
  // Up to the next top-level route registration, which is where this handler certainly ends.
  const next = serverSource.indexOf("\napp.", start + marker.length);
  return serverSource.slice(start, next === -1 ? serverSource.length : next);
};

for (const relay of RELAYS) {
  test(`${relay.local.replace('app.', '').replace('("', ' ')} forwards the caller's session to the cloud`, () => {
    const body = handlerBody(relay.local);
    assert.ok(
      body.includes(relay.cloud),
      `this relay no longer calls ${relay.cloud}; update this test with the route it calls now`,
    );
    assert.ok(
      body.includes("forwardedCloudAuthHeaders"),
      `this relay calls ${relay.cloud} without forwardedCloudAuthHeaders, so the cloud sees an `
        + "anonymous request and answers 401 AUTH_SESSION_REQUIRED on every call",
    );
    assert.ok(
      body.includes("extractSessionToken(req)"),
      "the forwarded token must come from the request's verified session, never from a body field",
    );
  });
}

test("server.js imports the helper rather than hand-rolling the headers", () => {
  assert.ok(
    /require\("\.\/cloudRelayAuth"\)/.test(serverSource),
    "server.js must import ./cloudRelayAuth so every relay builds these headers the same way",
  );
});
