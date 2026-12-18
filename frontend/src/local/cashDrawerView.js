/**
 * The Cash Drawer screen's logic, away from App.jsx so it can be tested.
 *
 * What this screen asks a person to do is one thing: count the drawer and type the number. Every
 * other figure on it comes from the books. So the work here is almost all about saying the true
 * thing in the four situations the screen can be in -- and in particular about never showing a
 * confident "₹0.00 expected" when the real answer is "the books could not be read", because a
 * person counting against a zero would record the whole day's takings as missing.
 */

/** The four states, and a fifth for a failed load that must never read as any of them. */
export const CASH_DAY_STATE = Object.freeze({
  ERROR: "ERROR",
  LOADING: "LOADING",
  BOOKS_OFF: "BOOKS_OFF",
  OPEN: "OPEN",
  COUNTED: "COUNTED",
});

/** The notes and coins in use, biggest first. Counting them is optional, always. */
export const CASH_DENOMINATIONS = Object.freeze([500, 200, 100, 50, 20, 10, 5, 2, 1]);

/*
 * A number, or null when there isn't one.
 *
 * `Number(null)` and `Number("")` are both 0, which has bitten this feature three times: a count
 * nobody has entered would read as a count of nothing and the whole drawer would look short. So
 * absence is checked before the conversion, every time.
 */
const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/**
 * Which situation the screen is in.
 *
 * A failed load is its own answer and is checked first: a screen that cannot read the day knows
 * nothing about it, and every other state here would be a claim.
 */
export const cashDayState = ({ loadState, payload } = {}) => {
  const status = String(loadState?.status || "").toLowerCase();
  if (status === "failed") return CASH_DAY_STATE.ERROR;
  if (!payload || status === "loading" || status === "") return CASH_DAY_STATE.LOADING;
  if (payload.postingEnabled !== true) return CASH_DAY_STATE.BOOKS_OFF;
  const sessionStatus = String(payload.session?.session_status || "").toUpperCase();
  return sessionStatus === "CLOSED" ? CASH_DAY_STATE.COUNTED : CASH_DAY_STATE.OPEN;
};

/** One sentence saying where the day stands, in the owner's words. */
export const cashDayHeadline = (state, payload = {}) => {
  switch (state) {
    case CASH_DAY_STATE.ERROR:
      return "The cash day could not be read, so nothing here is this shop's figure. Try again in a moment.";
    case CASH_DAY_STATE.LOADING:
      return "Reading the day.";
    case CASH_DAY_STATE.BOOKS_OFF:
      return "Counting needs the double-entry books on: until then the books hold no expected cash for today. Settings > Double-Entry Books.";
    case CASH_DAY_STATE.COUNTED:
      return `This day is counted and closed. ${countOutcome({
        expected: payload.session?.expected_amount,
        counted: payload.session?.counted_amount,
      }).sentence}`;
    case CASH_DAY_STATE.OPEN:
    default:
      return "Count the cash in the drawer and type the total. The books' own figure is beside it.";
  }
};

/**
 * Counted against expected.
 *
 * `kind` is SHORT, OVER or MATCH, and UNKNOWN when either figure is missing -- which is not the
 * same as a difference of nothing and must not be shown as one.
 */
export const countOutcome = ({ expected, counted } = {}) => {
  const expectedAmount = finite(expected);
  const countedAmount = finite(counted);
  if (expectedAmount === null || countedAmount === null) {
    return { kind: "UNKNOWN", difference: null, sentence: "Nobody has counted this day yet." };
  }
  const difference = round2(countedAmount - expectedAmount);
  if (difference === 0) return { kind: "MATCH", difference: 0, sentence: "The drawer matched the books exactly." };
  if (difference < 0) {
    return {
      kind: "SHORT",
      difference,
      sentence: `The drawer was short by ₹${Math.abs(difference).toFixed(2)}, which the books now carry as a shortage.`,
    };
  }
  return {
    kind: "OVER",
    difference,
    sentence: `The drawer held ₹${difference.toFixed(2)} more than the books expected, which the books now carry as a surplus.`,
  };
};

/** Notes and coins added up, for whoever would rather count by denomination. */
export const denominationTotal = (counts = {}) => (
  CASH_DENOMINATIONS.reduce((sum, note) => {
    const pieces = Number(counts?.[note]);
    return Number.isFinite(pieces) && pieces > 0 ? sum + note * Math.trunc(pieces) : sum;
  }, 0)
);

/**
 * Why the Close button cannot be pressed yet, or "" when it can.
 *
 * A reason, not a disabled button on its own: a button that does nothing and says nothing is the
 * thing people complain about, and all four reasons here are things the person can act on.
 */
export const closeBlockedReason = ({ state, countedAmount, saving } = {}) => {
  if (saving) return "Saving the count.";
  if (state === CASH_DAY_STATE.ERROR) return "The day could not be read, so a count cannot be saved against it.";
  if (state === CASH_DAY_STATE.LOADING) return "Reading the day.";
  if (state === CASH_DAY_STATE.BOOKS_OFF) return "Turn the double-entry books on first.";
  if (state === CASH_DAY_STATE.COUNTED) return "This day is already counted. Reopen it to count again.";
  if (countedAmount === "" || countedAmount === null || countedAmount === undefined) {
    return "Type the cash that was counted.";
  }
  const counted = finite(countedAmount);
  if (counted === null || counted < 0) return "The counted cash has to be a number, and cannot be less than zero.";
  return "";
};

/**
 * The register, as rows a table can show.
 *
 * An open day has no count and no difference, and says so rather than showing a dash that reads
 * like a zero difference.
 */
export const registerRows = (register = []) => (
  (Array.isArray(register) ? register : []).map((row) => {
    const closed = String(row?.session_status || "").toUpperCase() === "CLOSED";
    const outcome = closed
      ? countOutcome({ expected: row?.expected_amount, counted: row?.counted_amount })
      : { kind: "OPEN", difference: null, sentence: "" };
    return {
      id: row?.id,
      businessDate: row?.business_date || null,
      openingAmount: finite(row?.opening_amount) ?? 0,
      expectedAmount: closed ? finite(row?.expected_amount) : null,
      countedAmount: closed ? finite(row?.counted_amount) : null,
      difference: outcome.difference,
      kind: closed ? outcome.kind : "OPEN",
      statusLabel: closed ? "Counted" : "Not counted yet",
      countedBy: row?.closed_by_name || null,
      openedBy: row?.opened_by_name || null,
      remarks: row?.close_remarks || null,
      reopenReason: row?.reopen_reason || null,
      countedTimes: Number(row?.close_count || 0),
    };
  })
);

/**
 * What the counted days add up to: how many were counted, how often the drawer was short, and by
 * how much in total. A shop that is short a little every day is the pattern this is for.
 */
export const registerSummary = (register = []) => {
  const rows = registerRows(register).filter((row) => row.kind !== "OPEN");
  let shortDays = 0;
  let overDays = 0;
  let shortTotal = 0;
  let overTotal = 0;
  for (const row of rows) {
    if (row.kind === "SHORT") {
      shortDays += 1;
      shortTotal += Math.abs(row.difference || 0);
    }
    if (row.kind === "OVER") {
      overDays += 1;
      overTotal += row.difference || 0;
    }
  }
  return {
    countedDays: rows.length,
    matchedDays: rows.filter((row) => row.kind === "MATCH").length,
    shortDays,
    overDays,
    shortTotal: round2(shortTotal),
    overTotal: round2(overTotal),
    netTotal: round2(overTotal - shortTotal),
  };
};
