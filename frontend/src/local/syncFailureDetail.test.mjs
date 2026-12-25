import test from "node:test";
import assert from "node:assert/strict";

import {
  buildFailedOperationLines,
  describeEntity,
  describeFailedOperation,
  describeFailureReason,
  isConflictRow,
  resolveFailedSyncPresentation,
} from "./syncFailureDetail.js";

test("an entity type becomes the word the shop uses for it", () => {
  assert.equal(describeEntity("sale"), "Bill");
  assert.equal(describeEntity("customer_order"), "Order");
  assert.equal(describeEntity("SALE_RETURN"), "Sale return");
});

test("an entity type nobody mapped is still readable, never blank", () => {
  assert.equal(describeEntity("rate_revision"), "Rate revision");
  assert.equal(describeEntity(""), "Record");
  assert.equal(describeEntity(undefined), "Record");
});

test("a stuck record keeps its id, because that is the handle the person has", () => {
  assert.equal(
    describeFailedOperation({ entity_type: "sale", entity_id: "251225-004" }),
    "Bill 251225-004"
  );
  assert.equal(describeFailedOperation({ entityType: "product", entityId: "004" }), "Product 004");
});

test("a record with no id names its kind rather than trailing an empty space", () => {
  assert.equal(describeFailedOperation({ entity_type: "expense", entity_id: "" }), "Expense");
});

test("the cloud's own words are shown verbatim", () => {
  assert.equal(
    describeFailureReason({ last_error: "Customer order requires at least one item" }),
    "Customer order requires at least one item"
  );
  assert.equal(describeFailureReason({ reason: "FOREIGN KEY constraint failed" }), "FOREIGN KEY constraint failed");
});

test("a refusal with no reason says so instead of rendering blank", () => {
  const blank = describeFailureReason({ last_error: "   " });
  assert.match(blank, /without giving a reason/);
  assert.match(describeFailureReason({}), /without giving a reason/);
});

test("a conflict is told apart from a refusal", () => {
  assert.equal(isConflictRow({ status: "conflict" }), true);
  assert.equal(isConflictRow({ status: "CONFLICT" }), true);
  assert.equal(isConflictRow({ status: "failed" }), false);
  assert.equal(isConflictRow({}), false);
});

test("each stuck row becomes one line carrying its own try count", () => {
  const lines = buildFailedOperationLines([
    { entity_type: "sale", entity_id: "A1", last_error: "Bill already cancelled", retry_count: 7, status: "failed" },
    { entity_type: "product", entity_id: "B2", last_error: "", retry_count: 0, status: "conflict" },
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].title, "Bill A1");
  assert.equal(lines[0].reason, "Bill already cancelled");
  assert.equal(lines[0].tries, 7);
  assert.equal(lines[0].conflict, false);
  assert.equal(lines[1].conflict, true);
  assert.match(lines[1].reason, /without giving a reason/);
});

test("a try count that is not a number counts as none, not as NaN on the screen", () => {
  const [line] = buildFailedOperationLines([{ entity_type: "sale", retry_count: null }]);
  assert.equal(line.tries, 0);
});

test("rows that are not a list produce no lines rather than throwing", () => {
  assert.deepEqual(buildFailedOperationLines(null), []);
  assert.deepEqual(buildFailedOperationLines("3"), []);
});

test("nothing stuck is the clear state, and shows no banner", () => {
  const view = resolveFailedSyncPresentation({ failedCount: 0, conflictCount: 0, rows: [] });
  assert.equal(view.state, "clear");
  assert.equal(view.stuck, 0);
  assert.equal(view.headline, "");
});

test("a count with no rows admits the reasons could not be read", () => {
  const view = resolveFailedSyncPresentation({ failedCount: 1, rows: [] });
  assert.equal(view.state, "unavailable");
  assert.equal(view.stuck, 1);
  assert.match(view.headline, /could not read why/);
});

test("a count with rows names them, and says the rest did reach the cloud", () => {
  const view = resolveFailedSyncPresentation({
    failedCount: 1,
    rows: [{ entity_type: "sale", entity_id: "251225-004", last_error: "Bill already cancelled", status: "failed" }],
  });
  assert.equal(view.state, "detailed");
  assert.equal(view.stuck, 1);
  assert.equal(view.lines[0].title, "Bill 251225-004");
  assert.match(view.headline, /Everything else has/);
});

test("conflicts count towards what is stuck, beside refusals", () => {
  const view = resolveFailedSyncPresentation({
    failedCount: 1,
    conflictCount: 2,
    rows: [
      { entity_type: "sale", entity_id: "A", status: "failed", last_error: "no" },
      { entity_type: "sale", entity_id: "B", status: "conflict", last_error: "clash" },
      { entity_type: "sale", entity_id: "C", status: "conflict", last_error: "clash" },
    ],
  });
  assert.equal(view.stuck, 3);
  assert.match(view.headline, /3 changes have/);
});

test("more rows than the count still reports the rows, never fewer", () => {
  const view = resolveFailedSyncPresentation({
    failedCount: 0,
    rows: [{ entity_type: "sale", entity_id: "A", status: "failed", last_error: "no" }],
  });
  assert.equal(view.state, "detailed");
  assert.equal(view.stuck, 1);
});

test("a missing argument object does not throw", () => {
  assert.equal(resolveFailedSyncPresentation().state, "clear");
});
