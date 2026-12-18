import test from "node:test";
import assert from "node:assert/strict";

import {
  CASH_DAY_STATE,
  CASH_DENOMINATIONS,
  cashDayHeadline,
  cashDayState,
  closeBlockedReason,
  countOutcome,
  denominationTotal,
  registerRows,
  registerSummary,
} from "./cashDrawerView.js";

test("a failed load is its own state and never reads as a day with no cash", () => {
  assert.equal(cashDayState({ loadState: { status: "failed" }, payload: null }), CASH_DAY_STATE.ERROR);
  // Even with a payload still in hand from the last load: a failed read knows nothing about now.
  assert.equal(
    cashDayState({ loadState: { status: "failed" }, payload: { postingEnabled: true, session: { session_status: "OPEN" } } }),
    CASH_DAY_STATE.ERROR
  );
  assert.match(cashDayHeadline(CASH_DAY_STATE.ERROR), /could not be read/i);
});

test("the books being off is its own state, with the screen that turns them on named", () => {
  const state = cashDayState({ loadState: { status: "ready" }, payload: { postingEnabled: false } });
  assert.equal(state, CASH_DAY_STATE.BOOKS_OFF);
  assert.match(cashDayHeadline(state), /Double-Entry Books/);
});

test("an open day and a counted day are told apart by the row's own status", () => {
  const open = { loadState: { status: "ready" }, payload: { postingEnabled: true, session: { session_status: "OPEN" } } };
  const counted = {
    loadState: { status: "ready" },
    payload: { postingEnabled: true, session: { session_status: "CLOSED", expected_amount: 1000, counted_amount: 950 } },
  };
  assert.equal(cashDayState(open), CASH_DAY_STATE.OPEN);
  assert.equal(cashDayState(counted), CASH_DAY_STATE.COUNTED);
  // A day nobody has opened yet is an open day, not an error: the first count creates the row.
  assert.equal(cashDayState({ loadState: { status: "ready" }, payload: { postingEnabled: true, session: null } }), CASH_DAY_STATE.OPEN);
  assert.match(cashDayHeadline(CASH_DAY_STATE.COUNTED, counted.payload), /short by ₹50\.00/);
});

test("short, over and exact each read differently, and a missing count is none of them", () => {
  assert.equal(countOutcome({ expected: 4000, counted: 3850 }).kind, "SHORT");
  assert.equal(countOutcome({ expected: 4000, counted: 3850 }).difference, -150);
  assert.equal(countOutcome({ expected: 1000, counted: 1075.5 }).kind, "OVER");
  assert.equal(countOutcome({ expected: 1000, counted: 1075.5 }).difference, 75.5);
  assert.equal(countOutcome({ expected: 1000, counted: 1000 }).kind, "MATCH");
  // Not counted yet is UNKNOWN, never a difference of zero -- which would read as "it matched".
  assert.equal(countOutcome({ expected: 1000, counted: null }).kind, "UNKNOWN");
  assert.equal(countOutcome({ expected: 1000, counted: null }).difference, null);
  assert.equal(countOutcome({}).kind, "UNKNOWN");
});

test("a counted zero is a real count, because a drawer can genuinely be empty", () => {
  const outcome = countOutcome({ expected: 0, counted: 0 });
  assert.equal(outcome.kind, "MATCH");
  assert.equal(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: 0 }), "");
});

test("notes and coins add up, and a blank or silly count adds nothing", () => {
  assert.equal(denominationTotal({ 500: 2, 100: 3, 10: 1 }), 1310);
  assert.equal(denominationTotal({ 500: "", 200: null, 100: -4, 50: 1.7 }), 50, "whole pieces only, nothing negative");
  assert.equal(denominationTotal({}), 0);
  assert.deepEqual([...CASH_DENOMINATIONS], [500, 200, 100, 50, 20, 10, 5, 2, 1]);
});

test("the Close button always says why it cannot be pressed", () => {
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: "" }), /Type the cash/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: "abc" }), /has to be a number/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: -1 }), /less than zero/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.BOOKS_OFF, countedAmount: 100 }), /books on first/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.COUNTED, countedAmount: 100 }), /already counted/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.ERROR, countedAmount: 100 }), /could not be read/);
  assert.match(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: 100, saving: true }), /Saving/);
  assert.equal(closeBlockedReason({ state: CASH_DAY_STATE.OPEN, countedAmount: "4500.50" }), "");
});

test("the register shows an open day as not counted, with no difference of its own", () => {
  const rows = registerRows([
    { id: 2, business_date: "2026-12-18", session_status: "OPEN", opening_amount: 500 },
    {
      id: 1, business_date: "2026-12-17", session_status: "CLOSED", opening_amount: 300,
      expected_amount: 4000, counted_amount: 3850, closed_by_name: "Owner", opened_by_name: "Cashier",
      close_count: 2, reopen_reason: "counted the wrong drawer",
    },
  ]);
  assert.equal(rows[0].kind, "OPEN");
  assert.equal(rows[0].difference, null, "an open day has no difference, not a difference of zero");
  assert.equal(rows[0].statusLabel, "Not counted yet");
  assert.equal(rows[0].expectedAmount, null);
  assert.equal(rows[1].kind, "SHORT");
  assert.equal(rows[1].difference, -150);
  assert.equal(rows[1].countedBy, "Owner");
  assert.equal(rows[1].countedTimes, 2);
  assert.equal(rows[1].reopenReason, "counted the wrong drawer");
  assert.deepEqual(registerRows(null), [], "a failed list is not a row");
});

test("the register adds the counted days up, which is where a daily small shortage shows", () => {
  const summary = registerSummary([
    { session_status: "CLOSED", expected_amount: 1000, counted_amount: 990 },
    { session_status: "CLOSED", expected_amount: 1000, counted_amount: 980 },
    { session_status: "CLOSED", expected_amount: 1000, counted_amount: 1000 },
    { session_status: "CLOSED", expected_amount: 1000, counted_amount: 1005 },
    { session_status: "OPEN", opening_amount: 500 },
  ]);
  assert.equal(summary.countedDays, 4, "the open day is not a counted day");
  assert.equal(summary.shortDays, 2);
  assert.equal(summary.shortTotal, 30);
  assert.equal(summary.overDays, 1);
  assert.equal(summary.overTotal, 5);
  assert.equal(summary.matchedDays, 1);
  assert.equal(summary.netTotal, -25);
  assert.equal(registerSummary([]).countedDays, 0);
});
