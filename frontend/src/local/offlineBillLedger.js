// What this computer did while the cloud was not looking, and whether any of it has gone missing.
//
// ## The question behind this
//
// The owner, on whether modules should work offline at all: "ek dar he ki module agar chala skte
// he local me toh kahi chori na ho — safest solution batao iska. jisme mera kaam b naa atke aur
// chori b naa ho."
//
// Both halves of that are right, and the usual answer to one breaks the other. Switch offline
// billing off and the shop stops the moment the internet does. Leave it on and a bill can be rung
// up, the cash taken, and the bill deleted before anyone syncs.
//
// The way out is not to choose. Offline work stays on, and is made impossible to hide.
//
// ## Why a gap is the evidence
//
// Every POS bill is stamped `DDMMYY-NNN` — the date, then that day's running number **on this
// computer** (SQLite migration 031). Nothing renumbers it; a bill keeps its number for life. So
// the numbers a counter printed on a given day are 001, 002, 003 … with nothing skipped.
//
// That makes deletion self-reporting. Cancel a bill and it is still there, with its number and a
// `cancelled_by` against someone's name. Delete the row outright and the number it held is simply
// absent, and absence between two bills that do exist cannot be explained away. Nobody has to be
// trusted and nothing has to reach the cloud for this to work: the evidence is arithmetic on the
// device's own list.
//
// Only *interior* gaps count. The highest number of the day is where billing stopped, not a hole,
// and a counter that starts at 004 because the first three were made on another device is not
// missing anything this list can see.
//
// ## What this deliberately does not do
//
// It does not accuse. It reports a count, a total and the numbers that are not there, which is
// what an owner needs to go and ask. A missing bill has innocent explanations — a crash mid-save,
// a profile restored from a backup — and this module has no way to tell those from the other kind.
// Saying "3 bills are not accounted for" is true; saying who took the money is not this file's
// business and would be wrong as often as it was right.
//
// Pure: no React, no Tauri, so `node --test` loads it directly.

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

const BILL_NO = /^(\d{6})-(\d+)$/;

/**
 * `"311026-007"` split into the day it belongs to and its number on this computer.
 * `null` for anything that is not a bill number, including the bills that predate migration 031.
 */
export const billNumberParts = (billNo) => {
  const match = text(billNo).match(BILL_NO);
  if (!match) return null;
  const sequence = Number(match[2]);
  if (!Number.isInteger(sequence) || sequence <= 0) return null;
  return { day: match[1], sequence };
};

/** `"311026"` as `31/10/26`, for a person reading a report rather than a key. */
export const billDayLabel = (day) => {
  const value = text(day);
  return /^\d{6}$/.test(value) ? `${value.slice(0, 2)}/${value.slice(2, 4)}/${value.slice(4, 6)}` : "";
};

/**
 * Numbers this computer printed on a day and then stopped having.
 *
 * @returns {Array<{day: string, dayLabel: string, missing: Array<number>, firstSeen: number, lastSeen: number}>}
 *   one entry per day that has a hole, oldest day first. A day with no hole is not reported at all.
 */
export const findBillNumberGaps = (invoices = []) => {
  const days = new Map();
  for (const invoice of Array.isArray(invoices) ? invoices : []) {
    const parts = billNumberParts(invoice?.bill_no);
    if (!parts) continue;
    // A cancelled bill is present, not missing: it keeps its number and says who cancelled it.
    // Counting it as a hole would report every honest cancellation as a disappearance.
    if (!days.has(parts.day)) days.set(parts.day, new Set());
    days.get(parts.day).add(parts.sequence);
  }
  const gaps = [];
  for (const [day, seen] of [...days.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const numbers = [...seen].sort((left, right) => left - right);
    const firstSeen = numbers[0];
    const lastSeen = numbers[numbers.length - 1];
    const missing = [];
    for (let number = firstSeen + 1; number < lastSeen; number += 1) {
      if (!seen.has(number)) missing.push(number);
    }
    if (missing.length > 0) gaps.push({ day, dayLabel: billDayLabel(day), missing, firstSeen, lastSeen });
  }
  return gaps;
};

const isUnsynced = (invoice) => !["synced", "duplicate"].includes(text(invoice?.sync_status).toLowerCase());

/**
 * What this computer is holding that the cloud has not got, and anything unaccounted for.
 *
 * `waiting` is work in hand, not a problem: bills queue by design and go up when the cloud answers.
 * `gaps` is the opposite — a number that was issued and no longer has a bill against it.
 */
export const summariseOfflineWork = (invoices = []) => {
  const list = Array.isArray(invoices) ? invoices : [];
  const waiting = list.filter(isUnsynced);
  const waitingTotal = waiting.reduce((sum, invoice) => sum + (Number(invoice?.total_amount ?? invoice?.amount) || 0), 0);
  const cancelled = list.filter((invoice) => text(invoice?.sale_status).toUpperCase() === "CANCELLED").length;
  const gaps = findBillNumberGaps(list);
  return {
    waiting: waiting.length,
    waitingTotal,
    cancelled,
    gaps,
    missingCount: gaps.reduce((count, entry) => count + entry.missing.length, 0),
  };
};

/**
 * One line a shopkeeper can act on.
 *
 * The two facts are kept apart on purpose. Bills waiting to go up are normal and must not read as
 * an alarm, or the real alarm stops being heard.
 */
export const offlineWorkMessage = (summary) => {
  if (!summary) return "";
  if (summary.missingCount > 0) {
    const [first] = summary.gaps;
    const numbers = first.missing.slice(0, 4).join(", ");
    const more = first.missing.length > 4 ? ` and ${first.missing.length - 4} more` : "";
    return `${summary.missingCount} bill ${summary.missingCount === 1 ? "number is" : "numbers are"} unaccounted for on this computer `
      + `— ${first.dayLabel}: ${numbers}${more}. A cancelled bill keeps its number, so a number with no bill against it means the bill was removed. Ask who was on the counter that day.`;
  }
  if (summary.waiting > 0) {
    return `${summary.waiting} ${summary.waiting === 1 ? "bill is" : "bills are"} waiting on this computer to reach the cloud. Nothing is missing.`;
  }
  return "Every bill made on this computer has reached the cloud, and no bill number is unaccounted for.";
};
