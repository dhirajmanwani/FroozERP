import test from "node:test";
import assert from "node:assert/strict";

import {
  CORRECTION_STATUS_LABELS,
  closeBlockedReason,
  closeConsequence,
  correctionRequestRefusal,
  correctionRows,
  lockConsequence,
  periodRows,
  periodsHeadline,
  reopenRefusal,
} from "./periodCloseView.js";

const month = (code, extra = {}) => ({
  id: Number(code.replace("-", "")),
  periodCode: code,
  financialYear: "2026-27",
  startDate: `${code}-01`,
  endDate: `${code}-30`,
  status: "OPEN",
  entryCount: 12,
  debitTotal: 50000,
  creditTotal: 50000,
  difference: 0,
  balanced: true,
  reopenCount: 0,
  ...extra,
});

test("a failed load says so and never reads as 'every month is open'", () => {
  const headline = periodsHeadline(null, { status: "failed" });
  assert.match(headline, /could not be read/i);
  assert.doesNotMatch(headline, /open/i);
});

test("a month that does not balance cannot be closed, and the reason names the difference", () => {
  const rows = periodRows([month("2026-11", { balanced: false, difference: -25, creditTotal: 50025 })]);
  assert.equal(rows[0].balanced, false);
  const reason = closeBlockedReason(rows[0], rows);
  assert.match(reason, /₹25\.00/);
  assert.match(reason, /hold together/i);
});

test("months close oldest first, and the reason names the month in the way", () => {
  const rows = periodRows([month("2026-11"), month("2026-10")]);
  const november = rows.find((row) => row.periodCode === "2026-11");
  assert.match(closeBlockedReason(november, rows), /2026-10 is still open/);
  // Once October is closed, November is free.
  const afterOctober = periodRows([month("2026-11"), month("2026-10", { status: "CLOSED" })]);
  assert.equal(closeBlockedReason(afterOctober.find((row) => row.periodCode === "2026-11"), afterOctober), "");
});

test("what each step does is said before it is done, and locking says it cannot be undone", () => {
  const row = periodRows([month("2026-11")])[0];
  assert.match(closeConsequence(row), /can reopen 2026-11 later/i);
  assert.match(lockConsequence(row), /Nobody reopens a locked month/);
});

test("a locked month is offered nothing, and a reopened month is flagged", () => {
  const [locked, reopened] = periodRows([
    month("2026-10", { status: "LOCKED", lockedByName: "Dhiraj", reopenCount: 2 }),
    month("2026-11", { status: "CLOSED", reopenCount: 1, reopenReason: "A bill was missed" }),
  ]);
  assert.equal(locked.canClose, false);
  assert.equal(locked.canLock, false);
  assert.equal(locked.canReopen, false);
  assert.equal(locked.warn, false, "a locked month is settled, whatever happened before");
  assert.equal(reopened.canReopen, true);
  assert.equal(reopened.warn, true);
  assert.match(reopenRefusal(locked, "please"), /locked for good/i);
  assert.match(reopenRefusal(reopened, "  "), /Say why/);
  assert.equal(reopenRefusal(reopened, "A bill was missed"), "");
});

test("a correction is refused until it names an entry and says what is wrong", () => {
  assert.equal(correctionRequestRefusal({}).field, "correction-entry");
  assert.equal(correctionRequestRefusal({ entry_id: "0", reason: "x" }).field, "correction-entry");
  assert.equal(correctionRequestRefusal({ entry_id: "41", reason: "  " }).field, "correction-reason");
  assert.equal(correctionRequestRefusal({ entry_id: "41", reason: "Rate was wrong" }).message, "");
});

test("correction rows carry the month the entry belongs to, not the month it was corrected in", () => {
  const rows = correctionRows([
    { id: 1, entryId: 41, status: "REQUESTED", reason: "Rate wrong", voucherNo: "SA-41", periodCode: "2026-11", periodStatus: "CLOSED", amount: 1000, requestedByName: "Cashier" },
    { id: 2, entryId: 9, status: "APPROVED", reversalEntryId: 55, reason: "Duplicate", voucherNo: "SA-9", periodCode: "2026-10", amount: 500 },
  ]);
  assert.equal(rows[0].waiting, true);
  assert.equal(rows[0].statusLabel, CORRECTION_STATUS_LABELS.REQUESTED);
  assert.equal(rows[0].periodCode, "2026-11");
  assert.equal(rows[1].waiting, false);
  assert.equal(rows[1].reversalEntryId, 55);
});

test("the headline counts what is open, what does not balance and what is waiting", () => {
  const payload = {
    periods: [month("2026-12"), month("2026-11", { status: "CLOSED" }), month("2026-10", { balanced: false, difference: 5 })],
    corrections: [{ id: 1, status: "REQUESTED" }, { id: 2, status: "APPROVED" }],
  };
  const headline = periodsHeadline(payload);
  assert.match(headline, /One month does not balance/);
  assert.match(headline, /2 months are still open/);
  assert.match(headline, /1 correction is waiting/);
});

test("an empty ledger says it holds no month, which is not the same as every month being closed", () => {
  const headline = periodsHeadline({ periods: [], corrections: [] });
  assert.match(headline, /holds no month yet/i);
  assert.doesNotMatch(headline, /every month is closed/i);
});
