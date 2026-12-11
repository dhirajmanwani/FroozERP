import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the bill list is fetched for a bounded window, in one place", async () => {
  const { SALES_LIST_DAYS, salesListParams } = await import("./salesListWindow.js");
  assert.equal(SALES_LIST_DAYS, 90, "a quarter: long enough for a return or a reprint");
  assert.deepEqual(salesListParams(), { days: 90 });
  assert.deepEqual(salesListParams({ days: 30 }), { days: 30 });
  // The server refuses anything outside 1..3650 (`salesListWindow` in backend/server.js), so a
  // nonsense value falls back to the default rather than making the request fail.
  for (const bad of [0, -1, 4000, 1.5, "90", null, undefined, NaN]) {
    assert.deepEqual(salesListParams({ days: bad }), { days: 90 }, `days=${String(bad)}`);
  }
});

test("App.jsx: every bill-list caller sends the window", async () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // Three callers, all of which used to ask for every bill the branch had ever rung.
  const calls = [...app.matchAll(/\$\{API_URL\}\/sales`/g)];
  assert.ok(calls.length >= 2, "the bill-list callers are still here");
  assert.doesNotMatch(app, /axios\.get\(`\$\{API_URL\}\/sales`\)/, "no caller may ask for the whole history");
  assert.match(app, /axios\.get\(`\$\{API_URL\}\/sales`, \{ params: salesListParams\(\) \}\)/);
  // The desktop snapshot is the one real consumer of this list, so it carries the window too.
  assert.match(app, /\["sales", "\/sales", localSnapshot\?\.sales_history \|\| salesHistory, salesListParams\(\)\]/);
  // Only the helper is imported: the window's size is the module's business, not App.jsx's.
  assert.match(app, /import \{ salesListParams \} from "\.\/local\/salesListWindow"/);
});

test("the server keeps a backstop limit of its own", async () => {
  const server = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  const route = server.slice(server.indexOf('app.get("/sales", async (req, res) => {'));
  const body = route.slice(0, route.indexOf("const salesHistoryDateParams"));
  // A window the caller forgot is still bounded here: the route grew without limit for months
  // because it trusted its callers to send one, and none did.
  assert.match(body, /LIMIT \$\{SALES_LIST_MAX_ROWS\}/);
  assert.match(server, /const SALES_LIST_MAX_ROWS = \d+;/);
});
