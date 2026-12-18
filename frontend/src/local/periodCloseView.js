/**
 * Closing a month, and the correction workflow, away from App.jsx so it can be tested.
 *
 * Two screens' worth of logic in one place because they are one idea: a month is closed so that its
 * figures stop moving, and a correction is the only thing that may still touch what is inside it --
 * by posting the opposite entry in an open month, never by changing what is already there.
 *
 * The words on this screen are deliberately plain. A shopkeeper closing November is not being asked
 * about "period status transitions"; they are being told the month is signed off and what that
 * means.
 */

/** What a month is. The three the database already defines. */
export const PERIOD_STATUS_LABELS = Object.freeze({
  OPEN: "Open",
  CLOSED: "Closed",
  LOCKED: "Locked for good",
});

export const CORRECTION_STATUS_LABELS = Object.freeze({
  REQUESTED: "Waiting for the Owner",
  APPROVED: "Corrected",
  REJECTED: "Refused",
});

const finite = (value) => {
  // `Number(null)` and `Number("")` are both 0, and a month whose totals could not be read is not
  // a month whose totals are nothing.
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** The months, as rows, each saying in plain words what can be done with it and what cannot. */
export const periodRows = (periods = []) => (
  (Array.isArray(periods) ? periods : []).map((period) => {
    const status = String(period?.status || "OPEN").toUpperCase();
    const difference = finite(period?.difference);
    const balanced = period?.balanced === true;
    return {
      id: period?.id,
      periodCode: period?.periodCode || "",
      financialYear: period?.financialYear || "",
      startDate: period?.startDate || null,
      endDate: period?.endDate || null,
      status,
      statusLabel: PERIOD_STATUS_LABELS[status] || status,
      entryCount: Number(period?.entryCount || 0),
      debitTotal: finite(period?.debitTotal) ?? 0,
      creditTotal: finite(period?.creditTotal) ?? 0,
      difference: difference ?? 0,
      balanced,
      closingNote: period?.closingNote || null,
      closedByName: period?.closedByName || null,
      lockedByName: period?.lockedByName || null,
      reopenCount: Number(period?.reopenCount || 0),
      reopenReason: period?.reopenReason || null,
      canClose: status === "OPEN",
      canLock: status === "CLOSED",
      canReopen: status === "CLOSED",
      // A month reopened even once is a month whose figures somebody should look at twice, and
      // nothing else on this screen would say so.
      warn: status !== "LOCKED" && Number(period?.reopenCount || 0) > 0,
    };
  })
);

/**
 * Why this month cannot be closed yet, in the shopkeeper's words, or an empty string.
 *
 * Both reasons are the server's too (`backend/accountingPeriods.js`). They are repeated here so the
 * button is not offered for a thing that will be refused -- but the server is the one that decides,
 * because a screen can be out of date and the books cannot.
 */
export const closeBlockedReason = (row, rows = []) => {
  if (!row) return "";
  if (row.status === "LOCKED") return `${row.periodCode} is locked for good.`;
  if (row.status === "CLOSED") return `${row.periodCode} is already closed.`;
  if (!row.balanced) {
    return `${row.periodCode} does not balance: debits and credits differ by ₹${Math.abs(row.difference).toFixed(2)}. A month is not signed off until its books hold together.`;
  }
  const earlier = (Array.isArray(rows) ? rows : [])
    .filter((other) => other.status === "OPEN" && other.periodCode < row.periodCode)
    .map((other) => other.periodCode)
    .sort()[0];
  if (earlier) {
    return `${earlier} is still open. Months are closed oldest first, because an earlier month's figures feed this one.`;
  }
  return "";
};

/** What closing this month will do, said before it is done. */
export const closeConsequence = (row) => {
  if (!row) return "";
  return `Nothing more will post into ${row.periodCode}. If something turns up for that month afterwards, it goes into the current month as a correction, and the books will say so. You can reopen ${row.periodCode} later; a locked month you cannot.`;
};

/** What locking will do. Said plainly, because it is the one step on this screen with no way back. */
export const lockConsequence = (row) => {
  if (!row) return "";
  return `${row.periodCode} will be locked for good. Nobody reopens a locked month — not you, not an Admin, nobody. Lock a month only once its year is finished and filed.`;
};

/** Why a reopen cannot go through yet, or an empty string. */
export const reopenRefusal = (row, reason) => {
  if (!row) return "";
  if (row.status === "LOCKED") {
    return `${row.periodCode} is locked for good. Put the correction into the current month instead.`;
  }
  if (row.status !== "CLOSED") return `${row.periodCode} is already open.`;
  if (!String(reason || "").trim()) return "Say why this month is being reopened.";
  return "";
};

/** The correction requests, as rows. Waiting ones come first, which is how the server sorts them. */
export const correctionRows = (corrections = []) => (
  (Array.isArray(corrections) ? corrections : []).map((correction) => {
    const status = String(correction?.status || "REQUESTED").toUpperCase();
    return {
      id: correction?.id,
      entryId: correction?.entryId,
      reversalEntryId: correction?.reversalEntryId || null,
      status,
      statusLabel: CORRECTION_STATUS_LABELS[status] || status,
      waiting: status === "REQUESTED",
      reason: correction?.reason || "",
      decisionNote: correction?.decisionNote || null,
      requestedByName: correction?.requestedByName || null,
      decidedByName: correction?.decidedByName || null,
      voucherNo: correction?.voucherNo || "",
      voucherType: correction?.voucherType || "",
      transactionDate: correction?.transactionDate || null,
      narration: correction?.narration || null,
      periodCode: correction?.periodCode || null,
      periodStatus: correction?.periodStatus ? String(correction.periodStatus).toUpperCase() : null,
      amount: finite(correction?.amount) ?? 0,
    };
  })
);

/** Why a correction cannot be asked for yet, or an empty string. */
export const correctionRequestRefusal = (draft = {}) => {
  const entryId = Number(draft.entry_id);
  if (!Number.isFinite(entryId) || entryId <= 0) {
    return { message: "Enter the voucher's entry number, as the Account Ledger shows it.", field: "correction-entry" };
  }
  if (!String(draft.reason || "").trim()) {
    return { message: "Say what is wrong with this entry.", field: "correction-reason" };
  }
  return { message: "", field: null };
};

/**
 * One sentence at the top of the screen, saying how the books stand.
 *
 * A failed load is its own sentence and says so. It is never shown as "everything is open", which
 * would invite a person to close a month over figures nobody could read.
 */
export const periodsHeadline = (payload, { status } = {}) => {
  if (String(status || "").toLowerCase() === "failed") {
    return "The accounting months could not be read. Nothing below says which months are closed.";
  }
  if (!payload || !Array.isArray(payload.periods)) return "Reading the accounting months.";
  const rows = periodRows(payload.periods);
  if (rows.length === 0) {
    return "The ledger holds no month yet. A month appears here the first time something posts into it.";
  }
  const open = rows.filter((row) => row.status === "OPEN");
  const unbalanced = rows.filter((row) => !row.balanced);
  const waiting = correctionRows(payload.corrections).filter((row) => row.waiting).length;
  const parts = [];
  if (unbalanced.length > 0) {
    parts.push(`${unbalanced.length === 1 ? "One month does" : `${unbalanced.length} months do`} not balance and cannot be closed`);
  }
  parts.push(open.length === 0 ? "every month is closed" : `${open.length === 1 ? "1 month is" : `${open.length} months are`} still open`);
  if (waiting > 0) parts.push(`${waiting === 1 ? "1 correction is" : `${waiting} corrections are`} waiting for you`);
  const sentence = parts.join(", ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
};
