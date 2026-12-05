"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { matchProductsInQuestion } = require("./frostProductMatch");
const { buildDeterministicAnswer } = require("./frostAnswer");

const PRODUCTS = [
  { product_id: 1, product_name: "Desi Kinnow" },
  { product_id: 2, product_name: "Shimla Apple" },
  { product_id: 3, product_name: "Kashmiri Apple" },
  { product_id: 4, product_name: "Robusta Banana" },
];

const names = (rows) => rows.map((row) => row.product_name);

test("a question names products by their own words, not by describing ones", () => {
  assert.deepEqual(names(matchProductsInQuestion(PRODUCTS, "kinnow kitna bika")), ["Desi Kinnow"]);
  assert.deepEqual(names(matchProductsInQuestion(PRODUCTS, "apple kitna bika aaj")), ["Shimla Apple", "Kashmiri Apple"]);
  assert.deepEqual(names(matchProductsInQuestion(PRODUCTS, "shimla apple kitna bika")), ["Shimla Apple"], "the whole name wins");
  assert.deepEqual(names(matchProductsInQuestion(PRODUCTS, "desi maal kitna bika")), [], "\"desi\" describes, it does not name");
  assert.deepEqual(matchProductsInQuestion(PRODUCTS, "aaj kitni sale hui"), []);
  assert.deepEqual(matchProductsInQuestion(null, "kinnow"), []);
});

test("how much sold: per named product, a real zero said plainly, and every unit kept apart", () => {
  const kinnow = { product_name: "Desi Kinnow", unit: "KG", quantity_sold: 42.5, quantity_returned: 2, quantity_net: 40.5 };
  const orange = { product_name: "Nagpur Orange", unit: "KG", quantity_sold: 0, quantity_returned: 0, quantity_net: 0 };
  const banana = { product_name: "Robusta Banana", unit: "DOZEN", quantity_sold: 12, quantity_returned: 0, quantity_net: 12 };
  const fact = (summary, rows = [kinnow, banana]) => ({ type: "stock_sold_by_product", rows, summary });
  assert.equal(
    buildDeterministicAnswer("SALES_FINANCE", [fact({ named: [kinnow, orange], totalsByUnit: {} })], { label: "This month" }),
    "This month: Desi Kinnow: 42.5 kg sold (2 kg came back, so 40.5 net). Nagpur Orange: nothing sold.",
  );
  assert.equal(
    buildDeterministicAnswer("STOCK_SOLD", [fact({ named: [], totalsByUnit: { KG: 42.5, DOZEN: 12 } })], { label: "Today" }),
    "Today: Sold 42.5 kg, 12 dozen in all. Desi Kinnow 42.5 kg, Robusta Banana 12 dozen.",
  );
  assert.equal(buildDeterministicAnswer("STOCK_SOLD", [fact({ named: [], totalsByUnit: {} }, [])], { label: "Today" }), "Today: nothing sold.");
  assert.match(
    buildDeterministicAnswer("STOCK_SOLD", [{ ...fact({ named: [] }), summary: { unavailable: true } }], { label: "Today" }),
    /sold quantities could not be read/,
  );
});
