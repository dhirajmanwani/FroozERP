import assert from "node:assert/strict";
import test from "node:test";
import { STOCK_FLOW_STATUS, filterStockFlowRows, formatStockFlowQuantity, resolveStockFlow } from "./stockFlow.js";

const flow = [
  { product_id: 3, product_global_id: "product-3", product_name: "Desi Kinnow", unit: "KG", in_qty: "100.000", sold_qty: "42.500", returned_qty: "2.000", wasted_qty: "1.500" },
  { product_id: 4, product_global_id: "product-4", product_name: "Banana", unit: "DOZEN", in_qty: "0", sold_qty: "12", returned_qty: "0", wasted_qty: "0" },
  { product_id: 5, product_name: "Apple", unit: "KG", in_qty: "50", sold_qty: "10", returned_qty: null, wasted_qty: "0" },
];

test("stock flow: sold, returned, wasted and what came in, per product and per unit", () => {
  const result = resolveStockFlow({ stockFlowReport: flow });
  assert.equal(result.status, STOCK_FLOW_STATUS.READY);
  assert.deepEqual(result.rows.map((row) => [row.productName, row.sold, row.netSold]), [["Desi Kinnow", 42.5, 40.5], ["Banana", 12, 12], ["Apple", 10, 10]]);
  assert.equal(result.totals.sold.get("KG"), 52.5, "kilograms add up with kilograms");
  assert.equal(result.totals.sold.get("DOZEN"), 12, "and never with dozens");
  assert.match(formatStockFlowQuantity(result.totals.sold), /12\.000 .*52\.500 /);
  assert.equal(formatStockFlowQuantity(new Map()), "0");
  assert.deepEqual(filterStockFlowRows(result.rows, "kinnow").map((row) => row.productName), ["Desi Kinnow"]);
});

test("stock flow: offline, a failed load or a failed section is never a table of zeros", () => {
  for (const data of [
    { offlineUnavailable: true, stockFlowReport: [] },
    { serverReportsError: "down", stockFlowReport: flow },
    { failedSections: ["stockFlowReport"], stockFlowReport: [] },
    {},
    { stockFlowReport: [{ product_name: "Bad", sold_qty: "abc" }] },
  ]) {
    const result = resolveStockFlow(data);
    assert.equal(result.status, STOCK_FLOW_STATUS.UNAVAILABLE);
    assert.ok(result.message.length > 10);
    assert.equal(result.totals, null);
  }
  assert.equal(resolveStockFlow({ stockFlowReport: [] }).status, STOCK_FLOW_STATUS.READY, "an empty answer is an answer");
});
