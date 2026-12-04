import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeServerExpenses, netProfitTrend, todayProfitTile } from "./profitAfterExpenses.js";
import { buildLocalDashboardSnapshot } from "./dashboardSnapshot.js";

const rupees = (n) => `₹${n.toFixed(2)}`;

test("Today's Profit takes today's expenses off and says how", () => {
  const tile = todayProfitTile({ profit: 1200, expenses: 777, format: rupees });
  assert.equal(tile.value, 423);
  assert.equal(tile.afterExpenses, true);
  assert.equal(tile.note, "Sales profit ₹1200.00 − expenses ₹777.00");
});

test("a day whose expenses beat its profit is a loss, not zero", () => {
  assert.equal(todayProfitTile({ profit: 100, expenses: 350 }).value, -250);
});

test("unknown expenses are never read as zero: the profit is labelled before expenses", () => {
  const tile = todayProfitTile({ profit: 1200, expenses: null, missingNote: "Not available offline", format: rupees });
  assert.equal(tile.value, 1200);
  assert.equal(tile.afterExpenses, false);
  assert.match(tile.note, /^Before expenses \(expenses: not available offline\)/);
});

test("unknown profit stays unknown", () => {
  const tile = todayProfitTile({ profit: null, expenses: 50, missingNote: "Could not load" });
  assert.equal(tile.value, null);
  assert.equal(tile.note, "Could not load");
});

test("the provisional-cost caveat is kept after the breakdown", () => {
  const tile = todayProfitTile({ profit: 10, expenses: 2, profitNote: "2 lines left out.", format: rupees });
  assert.equal(tile.note, "Sales profit ₹10.00 − expenses ₹2.00. 2 lines left out.");
});

test("net profit trend covers days with only an expense", () => {
  const rows = netProfitTrend(
    [{ date: "2026-12-03", grossProfit: 500 }],
    [{ date: "2026-12-03", expenses: 200 }, { date: "2026-12-04", expenses: 777 }],
  );
  assert.deepEqual(rows, [
    { date: "2026-12-03", grossProfit: 500, expenses: 200, netProfit: 300 },
    { date: "2026-12-04", grossProfit: 0, expenses: 777, netProfit: -777 },
  ]);
});

test("the server's expenses and purchases are merged into the desktop's own analytics", () => {
  const local = {
    profitTrend: [{ date: "2026-12-04", grossProfit: 1000 }],
    purchaseSalesComparison: [{ date: "2026-12-04", sales: 5000, purchases: 0 }],
    expenseTrend: [],
    netProfitTrend: [],
    expensesUnavailable: true,
  };
  const merged = mergeServerExpenses(local, {
    expenseTrend: [{ date: "2026-12-04", expenses: 777 }],
    purchaseSalesComparison: [{ date: "2026-12-04", sales: 4000, purchases: 3000 }],
  });
  assert.equal(merged.expensesUnavailable, false);
  assert.deepEqual(merged.expenseTrend, [{ date: "2026-12-04", expenses: 777 }]);
  assert.equal(merged.netProfitTrend[0].netProfit, 223);
  // Sales stay this computer's; purchases come from the server.
  assert.deepEqual(merged.purchaseSalesComparison, [{ date: "2026-12-04", sales: 5000, purchases: 3000 }]);
});

test("no server answer: expense and net-profit charts are marked unavailable, not drawn as gross", () => {
  const merged = mergeServerExpenses({ profitTrend: [{ date: "2026-12-04", grossProfit: 1000 }] }, null);
  assert.equal(merged.expensesUnavailable, true);
  assert.deepEqual(merged.netProfitTrend, []);
});

test("the local dashboard no longer plots sales profit as profit after expenses", () => {
  const snapshot = buildLocalDashboardSnapshot({ inventoryLots: [], products: [], sales: [], range: "7", today: "2026-12-04" });
  assert.deepEqual(snapshot.analytics.netProfitTrend, []);
  assert.equal(snapshot.analytics.expensesUnavailable, true);
});

test("App uses the after-expenses tile and fetches the server's expense trend on the desktop", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /\["Today's Profit", rupees\(profitTile\.value\), "trend", profitTile\.note\]/);
  assert.match(app, /axios\.get\(`\$\{API_URL\}\/dashboard-analytics`, \{ params: getDashboardParams\(range, customRange\) \}\)/);
  assert.match(app, /mergeServerExpenses\(localDashboard\.analytics, serverAnalytics\)/);
});
