import test from "node:test";
import assert from "node:assert/strict";

import { ledgerDocumentLink, ledgerItemLines, ledgerRowSource, mergeLedgerSources } from "./ledgerRowDetail.js";

test("a goods row lists what came in or went out, one line a fruit", () => {
  const row = { item_detail: "Apple 10KG @ 100 = 1000\nBanana 2.5KG @ 40 = 100" };
  assert.deepEqual(ledgerItemLines(row), ["Apple 10KG @ 100 = 1000", "Banana 2.5KG @ 40 = 100"]);
});

test("a money row has no item lines, and nothing is invented for it", () => {
  // item_detail is NULL on a payment, a receipt, an expense and a balance brought forward.
  assert.deepEqual(ledgerItemLines({ item_detail: null }), []);
  assert.deepEqual(ledgerItemLines({}), []);
  assert.deepEqual(ledgerItemLines({ item_detail: "" }), []);
  assert.deepEqual(ledgerItemLines({ item_detail: "   \n  " }), []);
});

test("a purchase row opens its purchase entry and a sale row opens its POS bill", () => {
  assert.deepEqual(ledgerDocumentLink({ source_type: "PURCHASE", source_id: 301 }), {
    kind: "PURCHASE",
    id: 301,
    label: "Open this purchase bill",
  });
  assert.deepEqual(ledgerDocumentLink({ source_type: "SALE", source_id: "200" }), {
    kind: "SALE",
    id: 200,
    label: "Open this bill",
  });
});

test("a row with no bill behind it opens nothing", () => {
  // Payments, receipts, expenses, waste and a balance brought forward have no bill screen; neither
  // does a row whose id is missing. None of them may offer to open document 0.
  for (const row of [
    { source_type: "SUPPLIER_PAYMENT", source_id: 9 },
    { source_type: "CUSTOMER_PAYMENT", source_id: 9 },
    { source_type: "EXPENSE", source_id: 9 },
    { source_type: null, source_id: null },
    { source_type: "SALE", source_id: 0 },
    { source_type: "SALE", source_id: "" },
    { source_type: "SALE", source_id: "abc" },
    { source_type: "PURCHASE" },
    {},
  ]) {
    assert.equal(ledgerDocumentLink(row), null, JSON.stringify(row));
    assert.equal(ledgerRowSource(row), null, JSON.stringify(row));
  }
});

test("a clubbed line opens the one bill it covers, and never picks one of several", () => {
  const first = mergeLedgerSources([], { source_type: "SALE", source_id: 200 });
  assert.deepEqual(first, [{ kind: "SALE", id: 200 }]);
  // The same bill twice (a bill and the money paid on it) is still that one bill.
  const again = mergeLedgerSources(first, { source_type: "SALE", source_id: "200" });
  assert.deepEqual(again, first);
  assert.equal(ledgerDocumentLink({ source_links: again }).id, 200);
  // A payment clubbed in adds nothing, because it opens nothing.
  assert.deepEqual(mergeLedgerSources(again, { source_type: "EXPENSE", source_id: 4 }), again);

  const two = mergeLedgerSources(again, { source_type: "SALE", source_id: 201 });
  assert.equal(two.length, 2);
  assert.equal(ledgerDocumentLink({ source_links: two }), null, "two bills on one line: no single bill to open");
  assert.equal(ledgerDocumentLink({ source_links: [] }), null);
  // A clubbed row's own source_type is the last row's and must not be used instead of the list.
  assert.equal(ledgerDocumentLink({ source_links: two, source_type: "SALE", source_id: 201 }), null);
});
