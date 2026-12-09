import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  REPLAY_IDENTITY_FIELDS,
  purchaseReplayBody,
  runPushCycle,
  runPushThenPull,
} from "./syncPushCycle.js";

const sale = (id) => ({ operation_id: id, entity_type: "sale", payload: { total: 10 } });
const purchase = (id, payload = {}) => ({ operation_id: id, entity_type: "purchase_grn", payload });
const accepted = (id) => ({ operation_id: id, status: "accepted" });

/** An in-memory outbox recording what got settled and what went back to pending. */
const harness = ({ pushRegular, replayPurchase } = {}) => {
  const applied = [];
  const released = [];
  return {
    applied,
    released,
    io: {
      now: () => "2026-10-04T00:00:00.000Z",
      pushRegular: pushRegular || (async (ops) => ({ acknowledgements: ops.map((op) => accepted(op.operation_id)), serverTime: "t1" })),
      replayPurchase: replayPurchase || (async (op) => ({ acknowledgement: accepted(op.operation_id), serverTime: "t2" })),
      applyAcks: async (acks, serverTime) => {
        applied.push(...acks.map((ack) => ack.operation_id));
        return { pendingOperations: 0, serverTime };
      },
      release: async (ids, message) => { released.push(...ids.map((id) => ({ id, message }))); },
      // syncService passes the connectivity classifier here; in these tests "the cloud is still
      // answering" is the interesting case, so the default is to carry on. The tests that want the
      // old stop-at-the-first-throw behaviour override it.
      continueAfterReplayFailure: () => true,
    },
  };
};

const sessionRefused = () => Object.assign(new Error("Request failed with status code 403"), { response: { status: 403 } });

test("sales the server accepted stay synced when every purchase replay throws", async () => {
  const h = harness({ replayPurchase: async () => { throw sessionRefused(); } });
  await assert.rejects(
    runPushCycle({ ...h.io, operations: [sale("s1"), sale("s2"), purchase("p1"), purchase("p2")] }),
    /403/,
  );
  assert.deepEqual(h.applied, ["s1", "s2"], "the sales still go up, and their acks are kept");
  assert.deepEqual(h.released.map((entry) => entry.id), ["p1", "p2"], "only the purchases go back to pending");
});

test("a purchase is replayed before the bills, so a bill's new lot already exists", async () => {
  const order = [];
  const h = harness({
    pushRegular: async (ops) => {
      order.push("push");
      return { acknowledgements: ops.map((op) => accepted(op.operation_id)), serverTime: "t1" };
    },
    replayPurchase: async (op) => {
      order.push(`replay:${op.operation_id}`);
      return { acknowledgement: accepted(op.operation_id), serverTime: "t2" };
    },
  });
  await runPushCycle({ ...h.io, operations: [sale("s1"), purchase("p1"), sale("s2")] });
  // The whole point of the 2026-12-08 fix: the lot an offline purchase created reaches the cloud
  // before the bill that sells from it, so the cloud can resolve it instead of refusing the bill.
  assert.deepEqual(order, ["replay:p1", "push"]);
});

test("a replay that fails does not hold the bills back, but is still reported", async () => {
  const h = harness({ replayPurchase: async () => { throw sessionRefused(); } });
  await assert.rejects(
    runPushCycle({ ...h.io, operations: [purchase("p1"), sale("s1")] }),
    /403/,
    "the purchase failure is still handed back to be shown to the owner",
  );
  assert.deepEqual(h.applied, ["s1"], "one stuck purchase must not keep every bill on this device");
  assert.deepEqual(h.released.map((entry) => entry.id), ["p1"]);
});

test("while the cloud is unreachable the cycle stops at the first replay failure", async () => {
  const h = harness({ replayPurchase: async () => { throw new Error("Network Error"); } });
  await assert.rejects(
    runPushCycle({
      ...h.io,
      continueAfterReplayFailure: () => false,
      operations: [purchase("p1"), purchase("p2"), sale("s1")],
    }),
    /Network Error/,
  );
  assert.deepEqual(h.applied, [], "nothing is sent into a wall after the first refusal");
  assert.deepEqual(h.released.map((entry) => entry.id).sort(), ["p1", "p2", "s1"]);
});

test("a purchase accepted before a later one throws is not released", async () => {
  let calls = 0;
  const h = harness({
    replayPurchase: async (op) => {
      calls += 1;
      if (calls === 2) throw new Error("Network Error");
      return { acknowledgement: accepted(op.operation_id) };
    },
  });
  await assert.rejects(runPushCycle({ ...h.io, operations: [purchase("p1"), purchase("p2"), purchase("p3")] }));
  // p3 is attempted now where it used to be abandoned: the cloud answered p2, so it is one
  // purchase it will not take, not an outage. Only p2 goes back to pending.
  assert.deepEqual(h.applied, ["p1", "p3"]);
  assert.deepEqual(h.released.map((entry) => entry.id), ["p2"]);
});

test("a failed /api/sync/push releases the bills but keeps an accepted purchase", async () => {
  const h = harness({ pushRegular: async () => { throw new Error("Network Error"); } });
  await assert.rejects(runPushCycle({ ...h.io, operations: [sale("s1"), purchase("p1")] }));
  // Before the purchases moved to the front this released both. p1 is now genuinely accepted by
  // the time the push fails, and releasing an accepted operation is the first failure this module
  // was written to stop -- it re-sends for ever something the server already has.
  assert.deepEqual(h.applied, ["p1"]);
  assert.deepEqual(h.released.map((entry) => entry.id), ["s1"]);
});

test("an operation a 200 response did not acknowledge is released, not left syncing", async () => {
  const h = harness({ pushRegular: async () => ({ acknowledgements: [accepted("s1"), accepted("not-sent")] }) });
  const result = await runPushCycle({ ...h.io, operations: [sale("s1"), sale("s2")] });
  assert.deepEqual(h.applied, ["s1"], "an ack for something not sent is not ours to apply");
  assert.deepEqual(h.released.map((entry) => entry.id), ["s2"]);
  assert.deepEqual(result.unacknowledged, ["s2"]);
  assert.match(h.released[0].message, /did not acknowledge/);
});

test("a clean push settles everything and releases nothing", async () => {
  const h = harness();
  const result = await runPushCycle({ ...h.io, operations: [sale("s1"), purchase("p1")] });
  assert.deepEqual(h.applied, ["p1", "s1"], "the purchase is settled first");
  assert.deepEqual(h.released, []);
  assert.equal(result.acknowledgementCount, 2);
  assert.equal(result.serverTime, "t1", "the regular push answers last, so its server time stands");
});

test("a replayed purchase carries no identity of its own; the session is the only identity", () => {
  const body = purchaseReplayBody(purchase("op-1", {
    user_id: 7, device_id: "FZDEV-OLD", company_id: 1, branch_id: 2, supplier_id: 9, items: [{ quantity: 1 }],
  }));
  for (const field of REPLAY_IDENTITY_FIELDS) assert.equal(Object.hasOwn(body, field), false, `${field} must not be sent`);
  assert.equal(body.queued_by_user_id, "7", "the author is kept as data");
  assert.equal(body.supplier_id, 9);
  assert.deepEqual(body.items, [{ quantity: 1 }]);
  assert.equal(body.idempotency_key, "op-1");
  assert.equal(body.operation_id, "op-1");
});

test("a failed push still lets the pull run, unless the cloud is unreachable", async () => {
  const pulls = [];
  const pullOnce = async () => { pulls.push(1); return { hasMore: pulls.length < 2 }; };
  const result = await runPushThenPull({
    push: async () => { throw sessionRefused(); },
    pullOnce,
    pullAfterPushFailure: () => true,
  });
  assert.equal(result.pullCompleted, true);
  assert.match(result.pushError.message, /403/, "the push failure is still handed back to be reported");
  assert.equal(pulls.length, 2, "the pull loop runs to the end");

  const offline = runPushThenPull({
    push: async () => { throw new Error("Network Error"); },
    pullOnce: async () => assert.fail("no pull when offline"),
    pullAfterPushFailure: () => false,
  });
  await assert.rejects(offline, /Network Error/);
});

test("when both fail, the push error is reported with the pull's attached", async () => {
  await assert.rejects(
    runPushThenPull({
      push: async () => { throw sessionRefused(); },
      pullOnce: async () => { throw new Error("pull broke"); },
      pullAfterPushFailure: () => true,
    }),
    (error) => /403/.test(error.message) && /pull broke/.test(error.pullError.message),
  );
});

test("syncService wires these in, and LOCAL_ONLY still stops before any of it", () => {
  const source = fs.readFileSync(new URL("./syncService.js", import.meta.url), "utf8");
  assert.match(source, /purchaseReplayBody\(operation\)/);
  assert.doesNotMatch(source, /\.\.\.\(operation\.payload \|\| \{\}\)/, "the raw payload spread must not come back");
  assert.match(source, /await runPushCycle\(\{/);
  assert.match(source, /await runPushThenPull\(\{/);
  assert.match(source, /pullAfterPushFailure: \(error\) => !error\?\.froozConnectivity && classifySyncError\(error, apiUrl\)\.online/);
  // Without this the cycle falls back to stopping at the first replay failure, and one purchase
  // the cloud refuses keeps every queued bill on the device.
  assert.match(source, /continueAfterReplayFailure:/);
  const syncNow = source.slice(source.indexOf("export async function syncNow"), source.indexOf("export async function initialPullForApprovedDevice"));
  assert.ok(
    syncNow.indexOf("cloudAccessDisabledByOwner()") < syncNow.indexOf("runPushThenPull"),
    "LOCAL_ONLY must return before the push/pull cycle",
  );
  assert.match(syncNow, /syncStage: "failed",\s*pullCompleted,/, "a failed cycle reports whether the pull finished");
  assert.match(syncNow, /syncStage: "idle",[^\n]*pullCompleted \}/);
});
