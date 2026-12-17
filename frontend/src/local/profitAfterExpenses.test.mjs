import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeServerExpenses, netProfitTrend, todayProfitTile } from "./profitAfterExpenses.js";
import { buildLocalDashboardSnapshot } from "./dashboardSnapshot.js";

const rupees = (n) => `₹${n.toFixed(2)}`;

test("Today's Profit takes today's expenses off and says how", () => {
  const tile = todayProfitTile({ profit: 1200, expenses: 777, waste: 0, format: rupees });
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
  const tile = todayProfitTile({ profit: 10, expenses: 2, waste: 0, profitNote: "2 lines left out.", format: rupees });
  assert.equal(tile.note, "Sales profit ₹10.00 − expenses ₹2.00. 2 lines left out.");
});

test("net profit trend covers days with only an expense", () => {
  const rows = netProfitTrend(
    [{ date: "2026-12-03", grossProfit: 500 }],
    [{ date: "2026-12-03", expenses: 200 }, { date: "2026-12-04", expenses: 777 }],
  );
  assert.deepEqual(rows, [
    { date: "2026-12-03", grossProfit: 500, expenses: 200, waste: 0, netProfit: 300 },
    { date: "2026-12-04", grossProfit: 0, expenses: 777, waste: 0, netProfit: -777 },
  ]);
});

test("waste at cost comes off Today's Profit with the expenses, and the note says so", () => {
  const tile = todayProfitTile({ profit: 1200, expenses: 777, waste: 32.13, format: rupees });
  assert.equal(tile.value, 390.87);
  assert.equal(tile.note, "Sales profit ₹1200.00 − expenses ₹777.00 − waste ₹32.13");
});

test("waste that could not be read is not taken as zero silently: the note says it is not counted", () => {
  const tile = todayProfitTile({ profit: 1200, expenses: 777, waste: null, format: rupees });
  assert.equal(tile.value, 423);
  assert.equal(tile.note, "Sales profit ₹1200.00 − expenses ₹777.00. Waste not counted (not loaded)");
});

test("net profit trend takes each day's waste off, including a day with only waste", () => {
  const rows = netProfitTrend(
    [{ date: "2026-12-05", grossProfit: 500 }],
    [{ date: "2026-12-05", expenses: 100 }],
    [{ date: "2026-12-05", waste: 32.13 }, { date: "2026-12-06", waste: 10 }],
  );
  assert.deepEqual(rows, [
    { date: "2026-12-05", grossProfit: 500, expenses: 100, waste: 32.13, netProfit: 367.87 },
    { date: "2026-12-06", grossProfit: 0, expenses: 0, waste: 10, netProfit: -10 },
  ]);
});

test("the server's waste trend reaches the desktop net profit chart", () => {
  const merged = mergeServerExpenses({ profitTrend: [{ date: "2026-12-05", grossProfit: 100 }] }, {
    expenseTrend: [],
    wasteTrend: [{ date: "2026-12-05", waste: 40 }],
  });
  assert.equal(merged.netProfitTrend[0].netProfit, 60);
});

test("the server takes waste off net profit in P&L, balance sheet and the dashboard chart", () => {
  const server = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  // The one profit rule moved to backend/financialTotals.js, which the P&L statement, the balance
  // sheet, the dashboard trend and the day-to-day report all reach (16 Dec 2026).
  const totals = readFileSync(new URL("../../../backend/financialTotals.js", import.meta.url), "utf8");
  assert.match(totals, /const wasteLoss = figure\("waste_cost"\);/);
  assert.match(totals, /- Number\(wasteLoss \|\| 0\)/);
  assert.match(totals, /netProfit: netProfitFromParts\(/);
  // One shared SQL answers both statements now, so waste at cost is read in exactly one place.
  const wasteSums = totals.match(/SUM\(cost_amount\) FROM waste_entries[\s\S]*?, 0\) AS waste_cost/g) || [];
  assert.equal(wasteSums.length, 1, `expected one shared waste total, found ${wasteSums.length}`);
  // At least the P&L statement and the balance sheet. A floor, not an exact count: the point is
  // that every caller reaches the one definition, so another one is the rule working. The third
  // is /reports/ledger-comparison, which puts the ledger's figure beside this one (Phase 5).
  const sharedCallers = server.split("financialTotalsSql()").length - 1;
  assert.ok(sharedCallers >= 2, `the P&L statement and the balance sheet must both run it, found ${sharedCallers}`);
  assert.match(server, /app\.get\("\/reports\/ledger-comparison"/, "the ledger comparison reads the same definition");
  // And both exclude a cancelled entry (migration 036). A waste entry can now be cancelled, which
  // puts its stock back on the lot -- so a total that still counted it would leave the stock
  // restored and the money lost, which is worse than having no cancel at all.
  for (const sum of wasteSums) {
    assert.match(sum, /COALESCE\(waste_status, 'ACTIVE'\) <> 'CANCELLED'/, `this waste total would still count a cancelled entry: ${sum}`);
  }
  assert.match(server, /wasteTrend/);
  const trendWaste = server.match(/SUM\(cost_amount\) AS waste[\s\S]{0,200}?FROM waste_entries[\s\S]*?GROUP BY/) || [];
  assert.ok(trendWaste.length, "the dashboard's own waste trend still reads waste_entries");
  assert.match(String(trendWaste[0]), /COALESCE\(waste_status, 'ACTIVE'\) <> 'CANCELLED'/);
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
