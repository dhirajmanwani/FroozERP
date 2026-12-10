import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  DEFAULT_REMINDER_TIME,
  normalizeReminderTime,
  pendingRateMessage,
  readReminderTime,
  reminderTimeNote,
  saveReminderTime,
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

/** A localStorage stand-in, and one that refuses, as a private window does. */
const fakeStorage = () => {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    read: (key) => values.get(key),
    size: () => values.size,
  };
};
const blockedStorage = () => ({
  getItem() { throw new Error("site data is blocked"); },
  setItem() { throw new Error("site data is blocked"); },
});

test("the reminder time can be changed, and only a real time is kept", () => {
  // The owner asked "time kese badlu?" and the answer was that he could not: the reminder was built
  // at a fixed hour with nothing anywhere to change it. These are the two halves of that box.
  const storage = fakeStorage();
  assert.equal(readReminderTime(storage), DEFAULT_REMINDER_TIME, "a device with nothing stored still reminds");

  assert.equal(saveReminderTime(storage, "20:30"), "20:30");
  assert.equal(readReminderTime(storage), "20:30");
  assert.equal(storage.read("froozerp_rate_reminder_time"), "20:30", "under the key the reminder reads");

  // Half-typed and nonsense values fall back rather than silently switching the reminder off. The
  // returned value is what took effect, so the screen can show that instead of what was typed.
  for (const bad of ["", "1", "banana", "25:00", "19:75", null, undefined]) {
    assert.equal(saveReminderTime(storage, bad), DEFAULT_REMINDER_TIME, `"${bad}" is not a time`);
  }
  assert.equal(readReminderTime(storage), DEFAULT_REMINDER_TIME);
  // Midnight is a real time and must survive, which a truthiness check on the string would not do.
  assert.equal(saveReminderTime(storage, "00:00"), "00:00");
  assert.equal(readReminderTime(storage), "00:00");
});

test("a device whose storage is blocked still reminds, it just does not remember", () => {
  const blocked = blockedStorage();
  assert.equal(readReminderTime(blocked), DEFAULT_REMINDER_TIME);
  assert.equal(saveReminderTime(blocked, "21:00"), "21:00", "the choice still takes effect for this run");
  assert.equal(readReminderTime(null), DEFAULT_REMINDER_TIME);
  assert.equal(readReminderTime(undefined), DEFAULT_REMINDER_TIME);
});

test("the note says the three things the time alone does not", () => {
  const note = reminderTimeNote("20:30");
  assert.match(note, /20:30/);
  assert.match(note, /Once a day/i, "not every hour");
  assert.match(note, /no rate entered/i, "and only when something is actually waiting");
  assert.match(note, /later/i, "a late start still gets told -- a reminder, not an alarm nobody hears");
  // A nonsense value is described as what will actually happen, not as itself.
  assert.match(reminderTimeNote("banana"), new RegExp(DEFAULT_REMINDER_TIME));
});

test("App.jsx: the setting has a home in Settings, and the reminder re-reads it", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /"settings\/rate-reminder": <RateReminderSettings \/>/, "a section of its own");
  assert.match(app, /eyebrow="Reminders"/);
  assert.match(app, /type="time"/, "a clock box, not free text");
  // Read on every check rather than once at startup, so a change takes effect within the minute
  // instead of at the next restart.
  assert.match(app, /reminderTime: readReminderTime\(reminderStorage\(\)\)/);
  const nav = fs.readFileSync(new URL("./appNavigation.js", import.meta.url), "utf8");
  assert.match(nav, /id: "settings\/rate-reminder"/, "and it can be found by searching Settings");
});
