/**
 * How long each link in the cloud-reachability chain waits, and why the order matters.
 *
 * Asking whether the cloud is there is not one request. It is two, nested:
 *
 *   the app  --(axios, this file's CLIENT timeout)-->  the local gateway
 *   the gateway  --(fetch, this file's GATEWAY timeout)-->  the cloud's /api/health
 *
 * The outer wait must be longer than the inner one. If it is not, the app gives up while the
 * gateway is still holding a request that was about to succeed, and then reports the cloud as
 * unreachable on the strength of its own impatience.
 *
 * ## What that cost, on 2026-12-08
 *
 * The app waited 5000 ms (4000 ms at sign-in) for a gateway that waited 8000 ms. With the database
 * cold -- which it is every morning, and for an hour after any outage, because a scale-to-zero
 * database takes seconds to answer its first query -- the cloud answered in more than 5 seconds
 * and less than 8. So:
 *
 *   - the gateway got a perfectly good answer,
 *   - the app had already given up with "timeout of 5000ms exceeded",
 *   - the screen said "Cloud Temporarily Unavailable" while /api/health in a browser answered
 *     `status: ok, database: reachable` on the same machine, seconds apart,
 *   - and thirteen bills sat in the queue with nowhere to go.
 *
 * The shop lost most of a day to a cloud that was working.
 *
 * `/api/time` kept succeeding throughout, which is the tell: it is the one probe that does not
 * touch the database, so it never took long enough to trip the shorter limit.
 */

/** The gateway's own wait for the cloud's /api/health (backend/desktopGateway.js). */
export const CLOUD_HEALTH_GATEWAY_TIMEOUT_MS = 8000;

/**
 * What the app allows for a round trip through the gateway. Longer than the gateway's own wait, by
 * enough to cover the gateway's work either side of it, so the app's verdict is always the
 * gateway's answer rather than the app's patience running out first.
 */
export const CLOUD_HEALTH_CLIENT_TIMEOUT_MS = 12000;

/**
 * True when the outer wait can actually outlast the inner one.
 *
 * Exported so the relationship is a thing a test can hold, not a pair of numbers two files apart
 * that someone tunes independently. Any client timeout at or below the gateway's is a client that
 * can only ever report its own impatience.
 */
export const clientOutlastsGateway = (
  clientMs = CLOUD_HEALTH_CLIENT_TIMEOUT_MS,
  gatewayMs = CLOUD_HEALTH_GATEWAY_TIMEOUT_MS,
) => Number.isFinite(clientMs) && Number.isFinite(gatewayMs) && clientMs > gatewayMs;
