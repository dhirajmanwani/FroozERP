import test from "node:test";
import assert from "node:assert/strict";

import {
  BOOKS_STATE,
  booksHeadline,
  booksState,
  nextSteps,
  replayLines,
  switchAction,
  switchConsequences,
} from "./accountingBooksView.js";

const settings = (extra = {}) => ({ postingEnabled: false, billsNotInLedger: 0, ...extra });

test("a failed load, a loading screen, off, partial and on are five different answers", () => {
  assert.equal(booksState({ error: "nope" }), BOOKS_STATE.ERROR);
  assert.equal(booksState({ loading: true }), BOOKS_STATE.LOADING);
  assert.equal(booksState({}), BOOKS_STATE.LOADING, "no settings yet is not 'off'");
  assert.equal(booksState({ settings: settings() }), BOOKS_STATE.OFF);
  assert.equal(
    booksState({ settings: settings({ postingEnabled: true, billsNotInLedger: 12 }) }),
    BOOKS_STATE.PARTIAL
  );
  assert.equal(booksState({ settings: settings({ postingEnabled: true }) }), BOOKS_STATE.ON);
});

test("a failed load never reads as 'the books are off'", () => {
  // The whole class of bug this repo keeps catching: an error rendering as a reassuring zero.
  const headline = booksHeadline(BOOKS_STATE.ERROR);
  assert.match(headline, /could not be read/);
  assert.doesNotMatch(headline, /switched off/);
});

test("the partial headline counts the bills still outside the books, and says what that means", () => {
  const many = booksHeadline(BOOKS_STATE.PARTIAL, settings({ billsNotInLedger: 412 }));
  assert.match(many, /412 bills/);
  assert.match(many, /are still outside/);
  assert.match(many, /do not cover the whole year/);
  const one = booksHeadline(BOOKS_STATE.PARTIAL, settings({ billsNotInLedger: 1 }));
  assert.match(one, /1 bill written/);
  assert.match(one, /is still outside/);
});

test("only the Owner is offered the switch, and only with a reason", () => {
  assert.equal(switchAction({ state: BOOKS_STATE.OFF, isOwner: false, reason: "go" }).disabled, true);
  assert.match(switchAction({ state: BOOKS_STATE.OFF, isOwner: false, reason: "go" }).note, /Only the Owner/);

  const noReason = switchAction({ state: BOOKS_STATE.OFF, isOwner: true });
  assert.equal(noReason.disabled, true);
  assert.match(noReason.note, /Say why/);
  assert.equal(switchAction({ state: BOOKS_STATE.OFF, isOwner: true, reason: "   " }).disabled, true);

  const ready = switchAction({ state: BOOKS_STATE.OFF, isOwner: true, reason: "Replay checked" });
  assert.equal(ready.disabled, false);
  assert.equal(ready.enabled, true, "from off, the switch turns the books on");
  assert.equal(ready.label, "Switch the books on");
});

test("the switch is not offered on top of a status that could not be read", () => {
  for (const state of [BOOKS_STATE.ERROR, BOOKS_STATE.LOADING]) {
    const action = switchAction({ state, isOwner: true, reason: "go" });
    assert.equal(action.disabled, true);
    assert.match(action.note, /readable before it can be changed/);
  }
});

test("from on or partial the switch turns the books off", () => {
  for (const state of [BOOKS_STATE.ON, BOOKS_STATE.PARTIAL]) {
    const action = switchAction({ state, isOwner: true, reason: "stopping" });
    assert.equal(action.label, "Switch the books off");
    assert.equal(action.enabled, false);
    assert.equal(action.disabled, false);
  }
});

test("switching on says plainly that it does not bring history in", () => {
  const on = switchConsequences(true);
  assert.ok(on.some((line) => /stay outside the books/.test(line)));
  assert.ok(on.some((line) => /refused rather than saved/.test(line)));
  assert.ok(on.some((line) => /no old figure is restated/.test(line)));
});

test("switching off says a posted entry is never deleted", () => {
  const off = switchConsequences(false);
  assert.ok(off.some((line) => /never deleted/.test(line)));
  assert.ok(off.some((line) => /exactly as it did before/.test(line)));
});

test("a replay reads as a sentence, with what it would not post", () => {
  const [line] = replayLines([
    {
      id: 7,
      status: "COMPLETED",
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      documentCounts: [{ key: "sales", posted: 120, failed: 0 }, { key: "expenses", posted: 8, failed: 2 }],
      unexplained: [
        { key: "stockTransfers", label: "Shop-to-shop transfers", count: 0 },
        { key: "lotStatusChanges", label: "Lot changes", count: 3 },
      ],
    },
  ]);
  assert.equal(line.posted, 128);
  assert.equal(line.failed, 2);
  assert.equal(line.range, "2026-11-01 to 2026-11-30");
  assert.match(line.summary, /128 entries posted/);
  assert.match(line.summary, /2 documents could not be placed/);
  // Only what was actually left out shows: a count of zero is not a warning.
  assert.deepEqual(line.notReplayed, ["Lot changes: 3"]);
});

test("a replay that was thrown away does not read as a failure", () => {
  const [line] = replayLines([{ id: 3, status: "REMOVED", documentCounts: [{ posted: 40 }] }]);
  assert.match(line.summary, /run and thrown away/);
  assert.doesNotMatch(line.summary, /could not/);
});

test("a replay with nothing recorded does not throw", () => {
  const [line] = replayLines([{ id: 1, status: "RUNNING" }]);
  assert.equal(line.posted, 0);
  assert.equal(line.range, "the whole history");
  assert.deepEqual(line.notReplayed, []);
  assert.deepEqual(replayLines(null), []);
  assert.deepEqual(replayLines(), []);
});

test("the next steps put the replay before the switch, not after it", () => {
  const off = nextSteps(BOOKS_STATE.OFF);
  assert.match(off[0], /Bring the old documents in first/);
  assert.match(off[1], /Read that comparison/);
  assert.match(off[2], /Then switch the books on/);

  assert.match(nextSteps(BOOKS_STATE.PARTIAL)[0], /still need bringing in/);
  assert.match(nextSteps(BOOKS_STATE.ON)[1], /reversing entry, never by an edit/);
  assert.deepEqual(nextSteps(BOOKS_STATE.ERROR), []);
});
