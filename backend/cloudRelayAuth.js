"use strict";

/**
 * The headers a desktop relay route must carry when it calls the cloud on the caller's behalf.
 *
 * ## The failure this exists to stop
 *
 * On a desktop install the app talks to its own local backend, and several local routes are pure
 * relays: they take a request, build a cloud request from it and forward it. `cloudFetchJson`
 * sends only `Content-Type` and `Cache-Control` unless a caller supplies headers, so a relay that
 * supplies none reaches the cloud **anonymously** -- and every cloud route behind `requireAuth`
 * (A-4 default-deny) answers it `401 AUTH_SESSION_REQUIRED`, for ever, for everyone.
 *
 * That was in the shop's cloud log on 2026-12-09, seconds after a successful sign-in:
 *
 *     login success { username: ..., device_id: 'FZDEV-...', role: 'Owner', ... }
 *     [auth-refused] 401 AUTH_SESSION_REQUIRED POST /api/sync/register-device
 *
 * The session was real and the token was in hand; the relay simply did not pass it on. The
 * `/api/auth/me` relay in `getCanonicalIdentity` had already been fixed this way once, one call
 * site at a time, which is how the other three were left behind. So the headers are built here,
 * once, by a function with a test, rather than spelled out at each relay.
 *
 * `POST /api/sync/register-device` is on the cloud's authenticated side **on purpose** --
 * `PUBLIC_ROUTES` in server.js records the reason: "looks like bootstrap and is called only after
 * login". The caller provably holds a token, so the relay has no excuse for not sending it.
 *
 * ## Why `x-user-id` rides along
 *
 * The cloud compares it against the token and rejects a mismatch. It is a value to be *checked*,
 * never a source of identity -- the same rule `getCanonicalIdentity` states, and the reason
 * `CLAUDE.md` forbids an identity taken from a header.
 *
 * Pure: no express, no fetch, no server.js. `node:test` loads it directly.
 */

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/**
 * @param {object} input
 * @param {string} input.sessionToken the caller's verified session token (`extractSessionToken`)
 * @param {string|number} input.userId the caller's user id, for the cloud to cross-check
 * @param {string} input.deviceId the device the relayed call is about
 * @returns {Record<string, string>} headers to merge into a `cloudFetchJson` call. Each field is
 *   omitted when absent rather than sent empty: `authorization: "Bearer "` is a malformed
 *   credential, and an empty `x-user-id` is a mismatch waiting to happen.
 */
const forwardedCloudAuthHeaders = ({ sessionToken = "", userId = "", deviceId = "" } = {}) => {
  const token = text(sessionToken);
  const user = text(userId);
  const device = text(deviceId);
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(user ? { "x-user-id": user } : {}),
    ...(device ? { "x-device-id": device } : {}),
  };
};

/** True when these headers can actually authenticate a cloud call. */
const carriesSessionCredential = (headers = {}) =>
  /^Bearer .+/.test(text(headers?.authorization));

module.exports = { forwardedCloudAuthHeaders, carriesSessionCredential };
