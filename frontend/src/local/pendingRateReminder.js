// Purchases whose rate was never entered, and the two ways of being reminded about them.
//
// ## The shop's own flow, in the owner's words
//
// "maal kharidna ya toh cash pr ya credit pr -> cash he toh usi time rate likha jayga aur payment
// vhi ka vhi ho jayga, aur agar credit he toh phle maal aayga -> maal bikka -> bas rate entry sham
// ko hoti he jo me bhul jata hu daalni abhi b itne pending purchases he."
//
// On credit the fruit arrives before anyone knows what it cost. The rate is settled with the
// supplier later and entered in the evening -- and the evening is when a shop is busiest and a
// person is tired. So it does not get entered, and the next day there is one more, and the
// purchases pile up with no cost against them. Every number that depends on cost is wrong while
// they sit there: the stock's value, the margin on everything sold out of those lots, and what is
// owed to the supplier.
//
// ## Why the existing figure was not enough
//
// The app already counted them. "Pending Bills: 7" sat on the Reports summary beside five other
// numbers, and he walked past it every day for weeks. A number that does not ask for anything is
// read as scenery. He asked for both of the things that would change that: something that stays
// in the way while any purchase is waiting, and a reminder at the hour he actually does this work.
//
// ## What is counted, and what is not
//
// Only `BILL_PENDING` -- goods received, rate not yet settled. A cancelled purchase is not waiting
// for anything. A completed one is done. And a purchase with no date cannot be aged, so it is
// counted but never claimed to be the oldest: saying "9 days" about a date nobody knows would be
// inventing the one fact that makes this urgent.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

export const PENDING_BILL_STATUS = "BILL_PENDING";

/** Where the evening reminder's hour is kept. Per device: it is one person's habit, not a policy. */
export const REMINDER_TIME_STORAGE_KEY = "froozerp_rate_reminder_time";
export const REMINDER_LAST_SHOWN_KEY = "froozerp_rate_reminder_last_shown";

/** Seven in the evening: after the mandi, before the shop closes. Changeable in Settings. */
export const DEFAULT_REMINDER_TIME = "19:00";

const dateKeyOf = (value) => {
  const raw = text(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "";
};

const wholeDaysBetween = (fromKey, toKey) => {
  const from = Date.parse(`${fromKey}T00:00:00Z`);
  const to = Date.parse(`${toKey}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.max(0, Math.round((to - from) / 86400000));
};

/**
 * @returns {{count: number, oldestDays: number|null, oldestSupplier: string, total: number}}
 *   `oldestDays` is null when nothing datable is waiting -- never 0, which would read as "today".
 */
export const summarisePendingRateEntries = (purchases = [], { today = "" } = {}) => {
  const todayKey = dateKeyOf(today) || new Date().toISOString().slice(0, 10);
  const waiting = (Array.isArray(purchases) ? purchases : []).filter((purchase) => (
    text(purchase?.purchase_bill_status).toUpperCase() === PENDING_BILL_STATUS
    && text(purchase?.purchase_status).toUpperCase() !== "CANCELLED"
  ));
  let oldestDays = null;
  let oldestSupplier = "";
  for (const purchase of waiting) {
    const key = dateKeyOf(purchase?.purchase_date);
    if (!key) continue;
    const days = wholeDaysBetween(key, todayKey);
    if (days === null) continue;
    if (oldestDays === null || days > oldestDays) {
      oldestDays = days;
      oldestSupplier = text(purchase?.supplier_name);
    }
  }
  const total = waiting.reduce((sum, purchase) => sum + (Number(purchase?.net_payable) || 0), 0);
  return { count: waiting.length, oldestDays, oldestSupplier, total };
};

const ageText = (summary) => {
  if (summary.oldestDays === null) return "";
  const who = summary.oldestSupplier ? ` from ${summary.oldestSupplier}` : "";
  if (summary.oldestDays === 0) return ` The oldest${who} came in today.`;
  return ` The oldest${who} has been waiting ${summary.oldestDays} ${summary.oldestDays === 1 ? "day" : "days"}.`;
};

/** What the reminder says. Names the work, its age, and where to do it. */
export const pendingRateMessage = (summary) => {
  if (!summary || summary.count === 0) return "";
  const what = summary.count === 1 ? "1 purchase is" : `${summary.count} purchases are`;
  return `${what} still waiting for the rate to be entered.${ageText(summary)} `
    + `Until the rate is in, those lots have no cost — the stock value, the profit on anything sold from them, and what you owe the supplier are all unfinished. Open Purchases to enter them.`;
};

const minutesOf = (clock) => {
  const match = text(clock).match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
};

/**
 * Is it time for the evening reminder, and has today's not been shown yet?
 *
 * Once a day, after the chosen hour, and only while something is actually waiting. "After" rather
 * than "at": a counter that was switched off at seven should still be told at half past, which is
 * the whole difference between a reminder and an alarm nobody hears.
 */
export const shouldRemindNow = ({ now = new Date(), reminderTime = DEFAULT_REMINDER_TIME, lastShownOn = "", pendingCount = 0 } = {}) => {
  if (!(pendingCount > 0)) return false;
  const at = minutesOf(reminderTime);
  if (at === null) return false;
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const todayKey = `${clock.getFullYear()}-${String(clock.getMonth() + 1).padStart(2, "0")}-${String(clock.getDate()).padStart(2, "0")}`;
  if (dateKeyOf(lastShownOn) === todayKey) return false;
  return clock.getHours() * 60 + clock.getMinutes() >= at;
};

/** A stored reminder time, or the default. Never a time the clock could not show. */
export const normalizeReminderTime = (value) => (minutesOf(value) === null ? DEFAULT_REMINDER_TIME : text(value));

/**
 * The reminder time this device is set to, read from storage, and never a time the clock could not
 * show. A device with nothing stored, or with storage blocked, gets the default evening hour rather
 * than no reminder at all.
 *
 * Here rather than in `App.jsx` for the same reason `weighingScale.js` keeps its saved port here:
 * a storage read that can throw is worth having one tested copy of.
 */
export const readReminderTime = (storage) => {
  try {
    return normalizeReminderTime(storage?.getItem(REMINDER_TIME_STORAGE_KEY) || "");
  } catch {
    return DEFAULT_REMINDER_TIME;
  }
};

/**
 * Remember the reminder time. Returns the value actually stored, so a caller shows what took effect
 * rather than what was typed -- a half-finished "1" in a time box must not become the reminder.
 *
 * A device whose storage is blocked keeps working on the default; it simply does not remember.
 */
export const saveReminderTime = (storage, value) => {
  const time = normalizeReminderTime(value);
  try {
    storage?.setItem(REMINDER_TIME_STORAGE_KEY, time);
  } catch {
    // Nothing to do: the reminder still fires at the default, and the box still shows the choice
    // for this run.
  }
  return time;
};

/**
 * What the shopkeeper is told the setting will do, in the words of the thing itself.
 *
 * Written out rather than left to the label because "19:00" on its own does not say that it is once
 * a day, that it only speaks when something is actually waiting, or that a late start still gets
 * told -- and those three are the whole behaviour.
 */
export const reminderTimeNote = (time) => {
  const at = normalizeReminderTime(time);
  return `Once a day, from ${at}, and only when some purchase still has no rate entered.`
    + " Open the app later than that and it still tells you.";
};
