/**
 * The posting switch, as the owner reads it.
 *
 * This is the one control in the product that decides whether the shop's documents reach the
 * double-entry books, so the screen's whole job is to make sure nobody turns it on while believing
 * something that is not true. Three facts have to be on it before the switch is:
 *
 *   - whether the books are on at all, and since when;
 *   - how many of the shop's own documents are still outside them, because a journal that starts
 *     today cannot state last month and a reader of a statement has no way to tell;
 *   - what the last replay of the old documents actually did, including what it refused to post.
 *
 * As everywhere else in this app, a failed load, a switched-off ledger and an empty ledger are
 * three different answers and none of them is a figure of zero.
 */

export const BOOKS_STATE = Object.freeze({
  ERROR: "error",
  LOADING: "loading",
  OFF: "off",
  PARTIAL: "partial",
  ON: "on",
});

/**
 * Which of the five the screen is in.
 *
 * `PARTIAL` is the one worth having: posting is on, but documents written before it was turned on
 * are still outside the journal. That is the normal state between switching on and replaying, and
 * it is the state in which a statement is most likely to be misread.
 */
export const booksState = ({ settings, error, loading } = {}) => {
  if (error) return BOOKS_STATE.ERROR;
  if (loading || !settings) return BOOKS_STATE.LOADING;
  if (settings.postingEnabled !== true) return BOOKS_STATE.OFF;
  if (Number(settings.billsNotInLedger || 0) > 0) return BOOKS_STATE.PARTIAL;
  return BOOKS_STATE.ON;
};

/** One sentence per state, in the owner's words, never a number on its own. */
export const booksHeadline = (state, settings = {}) => {
  switch (state) {
    case BOOKS_STATE.ERROR:
      return "The books' status could not be read, so nothing here is reliable right now.";
    case BOOKS_STATE.LOADING:
      return "Reading the books' status…";
    case BOOKS_STATE.OFF:
      return "The double-entry books are switched off. Every screen works exactly as it always has, and nothing is being posted.";
    case BOOKS_STATE.PARTIAL:
      return `The books are on, but ${Number(settings.billsNotInLedger || 0)} bill${Number(settings.billsNotInLedger || 0) === 1 ? "" : "s"} written before they were switched on ${Number(settings.billsNotInLedger || 0) === 1 ? "is" : "are"} still outside them. Until the old bills are brought in, these books do not cover the whole year.`;
    case BOOKS_STATE.ON:
      return "The books are on and every bill the shop has is in them.";
    default:
      return "";
  }
};

/**
 * What the switch's button says and whether it may be pressed.
 *
 * Only the Owner, and never while the status could not be read: a switch offered on top of an
 * unknown state is a switch that could be turning something off that is already off, and the audit
 * row it writes would then be a false record.
 */
export const switchAction = ({ state, isOwner, reason = "" } = {}) => {
  const turningOn = state === BOOKS_STATE.OFF;
  const label = turningOn ? "Switch the books on" : "Switch the books off";
  if (!isOwner) {
    return { label, disabled: true, note: "Only the Owner can switch the books on or off." };
  }
  if (state === BOOKS_STATE.ERROR || state === BOOKS_STATE.LOADING) {
    return { label, disabled: true, note: "The books' status has to be readable before it can be changed." };
  }
  if (!String(reason || "").trim()) {
    return { label, disabled: true, note: "Say why, so the change can be read back later." };
  }
  return { label, disabled: false, note: null, enabled: turningOn };
};

/**
 * What switching on actually does, spelled out before it is done.
 *
 * Deliberately not reassuring. Turning the books on changes nothing that already exists and does
 * not bring the shop's history in -- that is the replay, and it is somebody at a keyboard with the
 * database, not a button here. Saying so is the point: the owner asked for honest figures, and a
 * screen that implied the books were complete the moment the switch flipped would be the opposite.
 */
export const switchConsequences = (turningOn) => (turningOn
  ? [
    "From now on, every bill, purchase, payment and expense also writes its entry in the books, inside the same save.",
    "If an entry cannot be written, the document it belongs to is refused rather than saved without it.",
    "Nothing that already exists changes, and no old figure is restated.",
    "Documents written before today stay outside the books until the old ones are brought in.",
  ]
  : [
    "From now on, nothing new is posted, and every screen behaves exactly as it did before the books existed.",
    "Entries already posted stay exactly where they are: a posted entry is never deleted.",
    "The gap this leaves in the books is the honest record of a period when posting was off.",
  ]);

/** The last few replays, newest first, each as a line somebody can read without the raw JSON. */
export const replayLines = (replays = []) => (Array.isArray(replays) ? replays : []).map((replay) => {
  const counts = Array.isArray(replay.documentCounts) ? replay.documentCounts : [];
  const posted = counts.reduce((total, row) => total + Number(row.posted || 0), 0);
  const failed = counts.reduce((total, row) => total + Number(row.failed || 0), 0);
  const notReplayed = (Array.isArray(replay.unexplained) ? replay.unexplained : [])
    .filter((row) => Number(row.count || 0) > 0);
  return {
    id: replay.id,
    status: replay.status,
    range: replay.fromDate || replay.toDate
      ? `${replay.fromDate || "the beginning"} to ${replay.toDate || "today"}`
      : "the whole history",
    posted,
    failed,
    notReplayed: notReplayed.map((row) => `${row.label || row.key}: ${row.count}`),
    // A removed replay is not a failure and must not read as one: it is a run somebody looked at
    // and decided against, which is exactly what the dry run is for.
    summary: replay.status === "REMOVED"
      ? `Replay #${replay.id} was run and thrown away.`
      : `Replay #${replay.id}: ${posted} entries posted${failed > 0 ? `, ${failed} documents could not be placed` : ""}.`,
  };
});

/** What the owner is told to do next, in the order it has to happen. */
export const nextSteps = (state) => {
  if (state === BOOKS_STATE.OFF) {
    return [
      "Bring the old documents in first: the replay prints every figure beside the existing reports before it writes anything.",
      "Read that comparison. If a month disagrees, it is worth knowing why before the books go on.",
      "Then switch the books on here, and from that day the shop's own documents keep them up to date.",
    ];
  }
  if (state === BOOKS_STATE.PARTIAL) {
    return [
      "The old documents still need bringing in, or the books cover only the days since they were switched on.",
      "Until then, read the figures in Double-Entry Books (new) beside the existing reports, never on their own.",
    ];
  }
  if (state === BOOKS_STATE.ON) {
    return [
      "Check Ledger vs Reports every few days. While the two agree, the books are doing their job.",
      "If a figure disagrees, say so rather than adjusting it: a wrong entry is corrected by a reversing entry, never by an edit.",
    ];
  }
  return [];
};
