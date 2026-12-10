import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  DEFAULT_REMINDER_TIME,
  normalizeReminderTime,
  pendingRateMessage,
  shouldRemindNow,
  summarisePendingRateEntries,
} from "./pendingRateReminder.js";

const pending = (date, extra = {}) => ({ purchase_bill_status: "BILL_PENDING", purchase_date: date, ...extra });

test("only purchases actually waiting for a rate are counted", () => {
  const summary = summarisePendingRateEntries([
    pending("2026-12-01", { supplier_name: "Ramesh Traders", net_payable: 5000 }),
    pending("2026-12-08", { net_payable: 2000 }),
    { purchase_bill_status: "BILL_COMPLETED", purchase_date: "2026-11-01", net_payable: 9999 },
    pending("2026-12-02", { purchase_status: "CANCELLED", net_payable: 100 }),
  ], { today: "2026-12-10" });
  assert.equal(summary.count, 2, "completed and cancelled are not waiting for anything");
  assert.equal(summary.total, 7000);
  assert.equal(summary.oldestDays, 9);
  assert.equal(summary.oldestSupplier, "Ramesh Traders");
});

test("a purchase with no date is counted but never called the oldest", () => {
  // Saying "9 days" about a date nobody knows would invent the one fact that makes this urgent.
  const summary = summarisePendingRateEntries([pending(""), pending(null), pending("not a date")], { today: "2026-12-10" });
  assert.equal(summary.count, 3);
  assert.equal(summary.oldestDays, null, "null, not 0 — 0 would read as 'today'");
  assert.equal(pendingRateMessage(summary), "3 purchases are still waiting for the rate to be entered. "
    + "Until the rate is in, those lots have no cost — the stock value, the profit on anything sold from them, and what you owe the supplier are all unfinished. Open Purchases to enter them.");
});

test("nothing waiting says nothing at all", () => {
  const summary = summarisePendingRateEntries([{ purchase_bill_status: "BILL_COMPLETED" }], { today: "2026-12-10" });
  assert.equal(summary.count, 0);
  assert.equal(pendingRateMessage(summary), "");
  assert.equal(pendingRateMessage(null), "");
  assert.deepEqual(summarisePendingRateEntries([], { today: "2026-12-10" }).count, 0);
  assert.equal(summarisePendingRateEntries().count, 0);
});

test("the message says why it matters, not just how many", () => {
  const one = pendingRateMessage(summarisePendingRateEntries([pending("2026-12-10")], { today: "2026-12-10" }));
  assert.match(one, /^1 purchase is still waiting/);
  assert.match(one, /came in today/, "a purchase from today is not 'waiting 0 days'");
  assert.match(one, /no cost/, "the consequence, which is the reason to get up and do it");
  assert.match(one, /Open Purchases/, "and where to do it");
  const yesterday = pendingRateMessage(summarisePendingRateEntries([pending("2026-12-09")], { today: "2026-12-10" }));
  assert.match(yesterday, /waiting 1 day\./, "singular");
});

test("the evening reminder comes once a day, after the hour, only while something waits", () => {
  const at = (hours, minutes) => new Date(2026, 11, 10, hours, minutes, 0);
  const base = { reminderTime: "19:00", lastShownOn: "", pendingCount: 3 };
  assert.equal(shouldRemindNow({ ...base, now: at(18, 59) }), false, "not before the hour");
  assert.equal(shouldRemindNow({ ...base, now: at(19, 0) }), true);
  // After, not at: a counter switched off at seven must still be told at half past.
  assert.equal(shouldRemindNow({ ...base, now: at(21, 30) }), true);
  assert.equal(shouldRemindNow({ ...base, now: at(19, 30), lastShownOn: "2026-12-10" }), false, "once a day");
  assert.equal(shouldRemindNow({ ...base, now: at(19, 30), lastShownOn: "2026-12-09" }), true, "yesterday's does not count");
  assert.equal(shouldRemindNow({ ...base, now: at(19, 30), pendingCount: 0 }), false, "nothing waiting, nothing to say");
});

test("a reminder time that is not a time falls back rather than never firing", () => {
  for (const value of ["", null, "25:00", "19:60", "7pm", "19", "ok"]) {
    assert.equal(normalizeReminderTime(value), DEFAULT_REMINDER_TIME, `${String(value)} must fall back`);
    assert.equal(shouldRemindNow({ now: new Date(2026, 11, 10, 23, 0), reminderTime: value, pendingCount: 1 }), false,
      "an unreadable time is not silently treated as midnight");
  }
  assert.equal(normalizeReminderTime("06:30"), "06:30");
  assert.equal(normalizeReminderTime(" 21:15 "), "21:15");
});

test("the app shows it while anything waits, and again in the evening", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /summarisePendingRateEntries\(/, "the standing reminder");
  assert.match(app, /shouldRemindNow\(/, "and the evening one");
  assert.match(app, /pendingRateMessage\(/);
});
