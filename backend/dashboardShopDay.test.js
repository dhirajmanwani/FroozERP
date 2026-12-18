"use strict";

/**
 * The Dashboard's "today" is the shop's day, not the database's.
 *
 * Every "today" tile filtered on `CURRENT_DATE`. On a hosted Postgres that is the **UTC** date, so
 * from midnight until 05:30 IST the phone and the hosted web UI answered for YESTERDAY -- "Today's
 * Sales" showed the previous day's takings, with nothing saying so. The desktop app builds its own
 * Dashboard from this computer's rows and was right all along, which is why the two were never
 * both wrong at once and the fault looked like a sync problem.
 *
 * Driven through the real route against a scripted client, so what is proved is the parameter the
 * query is actually run with -- not that the source text says the right thing.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  loadServerApp,
  probe,
  setQueryResponder,
  clearQueryResponder,
} = require("./routeAuthCoverage");
const { issueDeviceSession } = require("./deviceSession");
const { indiaBusinessDateKey } = require("./saleReturns");

const TEST_SIGNING_KEY = "route-auth-coverage-isolated-signing-key-000000";
const PERMISSION_USER_SQL = /FROM\s+users\s+u\s+JOIN\s+roles\s+r/i;
const OWNER_ROW = {
  rows: [{ id: 7, full_name: "Probe Owner", username: "probe", branch_id: 1, role_name: "Owner", permissions: {} }],
  rowCount: 1,
};

/**
 * One probe, cached.
 *
 * Probing twice does not work here and fails open: the second `loadServerApp()` is a fresh app
 * whose database is still in its startup phase, so the handler's queries never reach the responder
 * and a test that looks for a bad query finds nothing and passes. Found by reverting the fix and
 * watching the second test stay green. Every test below reads this one capture, and each asserts
 * the capture is not empty before judging it.
 */
let captured = null;

const dashboardQueries = async () => {
  if (captured) return captured;
  const app = loadServerApp();
  const token = issueDeviceSession({
    userId: 7,
    deviceId: "FZDEV-SHOP-DAY",
    companyId: 1,
    branchId: 1,
    role: "Owner",
    secret: TEST_SIGNING_KEY,
  });
  const seen = [];
  setQueryResponder((sql, values) => {
    seen.push({ sql, values: values ? [...values] : [] });
    return PERMISSION_USER_SQL.test(sql) ? OWNER_ROW : undefined;
  });
  try {
    await probe(app, "GET", "/dashboard-metrics", {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    });
  } finally {
    clearQueryResponder();
  }
  captured = seen;
  return captured;
};

test("every dated Dashboard tile is asked for the shop's day, as a parameter", async () => {
  const seen = await dashboardQueries();
  const today = indiaBusinessDateKey();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);

  const dated = seen.filter((entry) => /\$2::date/.test(entry.sql));
  assert.ok(dated.length >= 8, `expected the dated tiles, saw ${dated.length}`);
  for (const entry of dated) {
    assert.equal(entry.values[1], today, `a tile was asked for ${entry.values[1]} instead of ${today}`);
  }

  // And the tile the owner reported is one of them.
  const todaySales = seen.find((entry) => /SUM\(total_amount\)[\s\S]*FROM sales[\s\S]*sale_date = \$2::date/.test(entry.sql));
  assert.ok(todaySales, "Today's Sales no longer reads the shop's day");
  assert.equal(todaySales.values[1], today);
});

test("no Dashboard tile decides its own day from the database's clock", async () => {
  const seen = await dashboardQueries();
  // Never judge an empty capture: a probe that reached no query would make this pass for the worst
  // possible reason.
  assert.ok(seen.length >= 15, `the probe saw only ${seen.length} queries, so this proves nothing`);
  // A tile that still says CURRENT_DATE is a tile that is wrong for five and a half hours a day.
  const stillUtc = seen.filter((entry) => /CURRENT_DATE/.test(entry.sql)
    && /\b(sales|expenses|sale_returns|waste_entries|supplier_payments|purchases)\b/i.test(entry.sql));
  assert.deepEqual(
    stillUtc.map((entry) => entry.sql.replace(/\s+/g, " ").slice(0, 120)),
    [],
    "these read the database's UTC date for the shop's day",
  );
});

test("the shop's day is India's, whatever the server's clock says", () => {
  // 00:30 IST on the 19th is 19:00 UTC on the 18th: the two calendars disagree, and the shop's one
  // is the answer. This is the whole of the bug, in one assertion.
  const atUtc = (iso) => new Date(iso);
  assert.equal(indiaBusinessDateKey(atUtc("2026-12-18T19:00:00Z")), "2026-12-19");
  assert.equal(indiaBusinessDateKey(atUtc("2026-12-18T18:29:00Z")), "2026-12-18");
  assert.equal(indiaBusinessDateKey(atUtc("2026-12-19T00:30:00Z")), "2026-12-19");
});
