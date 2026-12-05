import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  POS_TAB_LIMIT,
  canOpenPosTab,
  closePosTab,
  createPosTabs,
  emptyPosBillDraft,
  finishPosTab,
  openPosTab,
  posTabCloseQuestion,
  posTabLabel,
  posTabsLineCount,
  switchPosTab,
} from "./posTabs.js";

const bill = (lines, name = "") => ({ ...emptyPosBillDraft(), cart: lines.map((product) => ({ line_id: product, product_name: product })), customer: { ...emptyPosBillDraft().customer, name } });

test("a new tab puts the open bill away and starts empty", () => {
  const start = createPosTabs();
  const first = start.activeId;
  const { state, load } = openPosTab(start, bill(["Mango", "Apple"], "Ramesh"));
  assert.equal(state.tabs.length, 2);
  assert.notEqual(state.activeId, first);
  assert.deepEqual(load, emptyPosBillDraft());
  assert.equal(state.tabs[0].draft.cart.length, 2, "Ramesh's bill waits in its tab");
  assert.equal(state.tabs[1].draft, null, "the open tab's bill is in POS state");
  assert.equal(posTabsLineCount(state, [{ line_id: "Kiwi" }]), 3);
});

test("switching brings the waiting bill back exactly as it was", () => {
  const ramesh = bill(["Mango", "Apple"], "Ramesh");
  const opened = openPosTab(createPosTabs(), ramesh).state;
  const second = bill(["Kiwi"]);
  const { state, load } = switchPosTab(opened, opened.tabs[0].id, second);
  assert.equal(load, ramesh);
  assert.equal(state.activeId, opened.tabs[0].id);
  assert.equal(state.tabs[1].draft, second, "the bill left is kept");
  assert.equal(state.tabs[0].draft, null);
  assert.deepEqual(switchPosTab(state, state.activeId, ramesh).load, null, "the open tab: nothing to do");
  assert.deepEqual(switchPosTab(state, "nope", ramesh).load, null);
});

test("a saved bill closes its tab and the counter goes back to the waiting customer", () => {
  const ramesh = bill(["Mango"], "Ramesh");
  const opened = openPosTab(createPosTabs(), ramesh).state;
  const { state, load } = finishPosTab(opened);
  assert.equal(state.tabs.length, 1);
  assert.equal(load, ramesh);
  const alone = finishPosTab(state);
  assert.equal(alone.load, null, "the last tab stays, POS empties it as it always has");
  assert.equal(alone.state.tabs.length, 1);
});

test("closing: the open tab hands over to its neighbour, the only tab is emptied", () => {
  let state = createPosTabs();
  state = openPosTab(state, bill(["A"])).state;
  state = openPosTab(state, bill(["B"])).state; // tabs: A, B, (open, empty)
  const [a, b, c] = state.tabs.map((tab) => tab.id);
  const closeOther = closePosTab(state, a);
  assert.equal(closeOther.load, null);
  assert.deepEqual(closeOther.state.tabs.map((tab) => tab.id), [b, c]);
  const closeOpen = closePosTab(closeOther.state, c);
  assert.equal(closeOpen.state.activeId, b);
  assert.equal(closeOpen.load.cart[0].product_name, "B");
  const only = closePosTab(closeOpen.state, b);
  assert.equal(only.state.tabs.length, 1);
  assert.deepEqual(only.load, emptyPosBillDraft());
});

test("no more than the limit, and the tab says whose bill it is", () => {
  let state = createPosTabs();
  for (let i = 1; i < POS_TAB_LIMIT; i += 1) state = openPosTab(state, bill([])).state;
  assert.equal(canOpenPosTab(state), false);
  assert.equal(openPosTab(state, bill([])).load, null);
  assert.deepEqual(posTabLabel(bill(["A", "B"], "Ramesh"), 2), { title: "Ramesh", count: 2, countText: "2 items" });
  assert.deepEqual(posTabLabel(bill([], "Walk-in Customer"), 3), { title: "Bill 3", count: 0, countText: "empty" });
  assert.equal(posTabCloseQuestion(bill([]), 1), null);
  assert.equal(posTabCloseQuestion(bill(["A"], "Ramesh"), 1).title, "Close Ramesh?");
});

test("App.jsx: POS keeps its bill in tabs", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const pos = app.slice(app.indexOf("function PosBilling("), app.indexOf("function PosLeaveDialog("));
  assert.ok(pos.length > 0);
  assert.match(pos, /const \[billTabs, setBillTabs\] = useState\(resumedBills\.state\);/);
  assert.equal((pos.match(/finishPosTab\(/g) || []).length, 1);
  assert.equal((pos.match(/goBackToWaitingBill\(\);/g) || []).length, 2, "both checkout paths go back to the waiting bill");
  assert.match(pos, /onWorkChange\?\.\(\{ cartLines: posTabsLineCount\(billTabs, cart\), saving \}\);/);
  assert.match(pos, /className="pos-bill-tabs" role="tablist"/);
  assert.match(pos, /cart\.length > 0 && canOpenPosTab\(billTabsRef\.current\)/, "a sent order opens beside a half-made bill");
});

test("leaving POS parks every bill and coming back brings them out as they were", async () => {
  const { parkPosTabs, parkedPosLineCount, resumePosTabs } = await import("./posTabs.js");
  const draft = (lines, name = "") => ({ ...emptyPosBillDraft(), cart: lines.map((id) => ({ id })), customer: { ...emptyPosBillDraft().customer, name } });
  let state = createPosTabs();
  ({ state } = openPosTab(state, draft(["A", "B"], "Ramesh")));
  ({ state } = openPosTab(state, draft([])));
  const open = draft(["C"], "Suresh");
  const parked = parkPosTabs(state, open);
  assert.equal(parked.tabs.length, 2, "the empty tab is not kept");
  assert.equal(parked.activeId, state.activeId);
  assert.equal(parkedPosLineCount(parked), 3);

  const back = resumePosTabs(parked);
  assert.equal(back.load, open, "the open bill comes back on the counter");
  assert.equal(back.state.activeId, state.activeId);
  assert.equal(back.state.tabs.find((tab) => tab.id === back.state.activeId).draft, null);
  assert.equal(back.state.tabs[0].draft.customer.name, "Ramesh", "the waiting bill waits in its tab");
});

test("nothing on POS parks nothing, and POS then opens with one empty tab", async () => {
  const { parkPosTabs, parkedPosLineCount, resumePosTabs } = await import("./posTabs.js");
  const state = createPosTabs();
  assert.equal(parkPosTabs(state, emptyPosBillDraft()), null);
  assert.equal(parkedPosLineCount(null), 0);
  const fresh = resumePosTabs(null);
  assert.equal(fresh.load, null);
  assert.equal(fresh.state.tabs.length, 1);
});

test("a bill caught mid-save is left out, so it can never be billed twice", async () => {
  const { parkPosTabs } = await import("./posTabs.js");
  let state = createPosTabs();
  ({ state } = openPosTab(state, { ...emptyPosBillDraft(), cart: [{ id: "A" }] }));
  const parked = parkPosTabs(state, { ...emptyPosBillDraft(), cart: [{ id: "B" }] }, { dropOpen: true });
  assert.equal(parked.tabs.length, 1);
  assert.deepEqual(parked.tabs[0].draft.cart, [{ id: "A" }]);
  assert.equal(parked.activeId, parked.tabs[0].id, "the waiting bill becomes the open one");
  assert.equal(parkPosTabs(createPosTabs(), { ...emptyPosBillDraft(), cart: [{ id: "B" }] }, { dropOpen: true }), null);
});

test("a sent order arriving with POS opens in a new tab beside the parked bills", async () => {
  const { parkPosTabs, resumePosTabs } = await import("./posTabs.js");
  const parked = parkPosTabs(createPosTabs(), { ...emptyPosBillDraft(), cart: [{ id: "A" }] });
  const back = resumePosTabs(parked, { openFresh: true });
  assert.equal(back.load, null, "the counter starts empty for the order");
  assert.equal(back.state.tabs.length, 2);
  assert.deepEqual(back.state.tabs[0].draft.cart, [{ id: "A" }]);
  assert.equal(back.state.tabs[1].id, back.state.activeId);
});

test("App.jsx: POS parks its bills as it closes and takes them back as it opens", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const pos = app.slice(app.indexOf("function PosBilling("), app.indexOf("function PosLeaveDialog("));
  assert.match(pos, /useState\(\(\) => resumePosTabs\(parkedBills, \{ openFresh:/);
  assert.match(pos, /parkPosTabs\(billTabsRef\.current, captureBillDraft\(\), \{ dropOpen: saving \}\)/);
  assert.match(pos, /return \(\) => onPark\?\.\(parkBillsRef\.current\(\)\);/);
  assert.match(app, /parkedBills=\{parkedPosBillsRef\.current\}\n\s+onPark=\{handlePosPark\}/);
  assert.match(app, /parkedPosBillsRef\.current = null;\n\s+setPosWork\(\{ cartLines: 0, saving: false \}\);\n\s+\}, \[user\?\.id\]\);/, "a new sign-in never sees the last person's bills");
});
