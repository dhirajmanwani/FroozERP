/**
 * The owner's own money, loans and deposits, as the Capital & Loans screen needs them.
 *
 * ## Why this exists
 *
 * The documents themselves are decided by `backend/capitalEntries.js`, which is the one place that
 * says which type means money in, money out, and what each one does to the balance sheet. The
 * screen still has to make three judgements of its own before it can draw anything:
 *
 *   1. which type may carry interest (only a loan repayment -- interest on anything else is
 *      refused by the server, and a box that can only produce a refusal should not be drawn);
 *   2. what the party box is called, which changes with the type -- "Who gave the loan" and "Who
 *      took it" are different questions and one generic "Party" label makes the register unreadable
 *      a month later;
 *   3. what the position tiles say, *including when the position could not be read*.
 *
 * Those three live here, where `node --test` can hold them still, rather than inside App.jsx.
 *
 * ## The rule this file exists to keep
 *
 * **A position that was not read is never a zero.** `GET /capital-entries` answers 500 with
 * `CAPITAL_ENTRIES_LOAD_FAILED` rather than a zeroed position precisely so the screen can say it
 * does not know. "Loan Outstanding ₹0.00" on a shop that owes two lakh is the mistake CLAUDE.md
 * names: a failed read that looks like a settled account. So `capitalPositionTiles` marks a tile
 * `unknown` whenever the load did not succeed or the figure is not a finite number, and the screen
 * prints `CAPITAL_FIGURE_UNREADABLE` instead of a rupee amount.
 *
 * A real zero is a different thing and stays a zero: a shop with no loan genuinely owes nothing,
 * and `??`/`||` would swallow that, so every check below is `Number.isFinite`, never a falsy test.
 */

/** What the screen may say it could not read. Short, because it goes in a tile. */
export const CAPITAL_FIGURE_UNREADABLE = "Could not be read";

/**
 * The six documents, mirroring `CAPITAL_ENTRY_TYPES` in `backend/capitalEntries.js`.
 *
 * Mirrored rather than fetched: the form has to be drawable before the first response arrives, and
 * the server refuses any key it does not know, so a drift here fails loudly on the first save
 * instead of writing something wrong. `GET /capital-entries` returns the server's own `types` map
 * as well, which is what `capitalEntryTypeChoices` reconciles against.
 */
export const CAPITAL_ENTRY_TYPES = Object.freeze([
  Object.freeze({ value: "CAPITAL_IN", label: "Capital Introduced", partyLabel: "Who put it in", allowsInterest: false }),
  Object.freeze({ value: "DRAWINGS", label: "Owner Drawings", partyLabel: "Who took it", allowsInterest: false }),
  Object.freeze({ value: "LOAN_RECEIVED", label: "Loan Received", partyLabel: "Who gave the loan", allowsInterest: false }),
  // The only type that may carry interest: the principal comes off the loan, the interest is a
  // cost of the period and shows on the P&L as "Less: Interest on Loan".
  Object.freeze({ value: "LOAN_REPAID", label: "Loan Repaid", partyLabel: "Who the loan is from", allowsInterest: true }),
  Object.freeze({ value: "DEPOSIT_PAID", label: "Deposit Paid", partyLabel: "Who holds the deposit", allowsInterest: false }),
  Object.freeze({ value: "DEPOSIT_REFUNDED", label: "Deposit Returned", partyLabel: "Who returned it", allowsInterest: false }),
]);

const normalizeType = (value) => String(value ?? "").trim().toUpperCase();

/** One type, or null. Null is never guessed into a default: a guessed type books the wrong money. */
export const capitalEntryType = (value) => {
  const key = normalizeType(value);
  return CAPITAL_ENTRY_TYPES.find((type) => type.value === key) || null;
};

/** What this type is called on screen and in the register. */
export const capitalEntryTypeLabel = (value) => capitalEntryType(value)?.label || normalizeType(value) || "";

/**
 * May this type carry interest. Drives whether the interest box is drawn at all, so a person is
 * never offered a box whose value the server would refuse.
 */
export const capitalEntryAllowsInterest = (value) => capitalEntryType(value)?.allowsInterest === true;

/**
 * What to call the party box for this type. Falls back to the neutral question rather than to one
 * type's wording, because "Who gave the loan" over a drawings entry is worse than a plain label.
 */
export const capitalPartyLabel = (value) => capitalEntryType(value)?.partyLabel || "Who this is with";

/**
 * The choices for the "what this is" dropdown.
 *
 * `serverTypes` is the `types` map `GET /capital-entries` returns. Where the server knows a type,
 * its label wins -- the server is the source of truth for the wording, and this way a label changed
 * in `backend/capitalEntries.js` reaches the screen without a frontend release. A type the server
 * does not list is dropped: offering it could only produce `CAPITAL_ENTRY_INVALID_REQUEST`.
 */
export const capitalEntryTypeChoices = (serverTypes = null) => {
  const known = serverTypes && typeof serverTypes === "object" ? serverTypes : null;
  return CAPITAL_ENTRY_TYPES
    .filter((type) => !known || Object.prototype.hasOwnProperty.call(known, type.value))
    .map((type) => ({
      ...type,
      label: (known && String(known[type.value]?.label || "").trim()) || type.label,
      partyLabel: (known && String(known[type.value]?.partyLabel || "").trim()) || type.partyLabel,
    }));
};

/** Is this register row a cancelled one. Cancelled rows stay visible and count nowhere. */
export const isCapitalEntryCancelled = (entry) =>
  String(entry?.entry_status || "ACTIVE").toUpperCase() === "CANCELLED";

/**
 * Why this draft cannot be saved yet, in the words the server would use, or "" when it can.
 *
 * The server checks all of this again (`readCapitalEntry`); it is asked here first so the cursor
 * lands on the gap instead of the person reading a refusal after the press.
 */
export const capitalDraftRefusal = (draft = {}) => {
  const type = capitalEntryType(draft.entry_type);
  if (!type) return { message: "Choose what this entry is: capital put in, drawings, a loan, or a deposit.", field: "capital-type" };
  const amount = Number(draft.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { message: "Enter how much money moved.", field: "capital-amount" };
  const interest = Number(draft.interest_amount);
  if (Number.isFinite(interest) && interest > 0 && !type.allowsInterest) {
    return { message: `Interest belongs only on a loan repayment, not on ${type.label.toLowerCase()}.`, field: "capital-interest" };
  }
  return { message: "", field: "" };
};

/**
 * What the save sends. Interest is only ever sent on the type that may carry it, so switching the
 * type after typing an interest figure cannot smuggle it through -- which the server would refuse,
 * losing the whole entry over a box the person could no longer see.
 */
export const capitalEntryPayload = (draft = {}) => {
  const type = capitalEntryType(draft.entry_type);
  const interest = Number(draft.interest_amount);
  return {
    entry_type: type ? type.value : normalizeType(draft.entry_type),
    amount: Number(draft.amount || 0),
    interest_amount: type?.allowsInterest && Number.isFinite(interest) && interest > 0 ? interest : 0,
    payment_mode: draft.payment_mode || "CASH",
    party_name: String(draft.party_name || "").trim(),
    reference_number: String(draft.reference_number || "").trim(),
    remarks: String(draft.remarks || "").trim(),
    entry_date: draft.entry_date || "",
  };
};

/** The five figures, in the order the owner reads them: his money, then what is owed, then costs. */
const POSITION_TILES = Object.freeze([
  Object.freeze({ key: "capitalIntroduced", label: "Capital Introduced" }),
  Object.freeze({ key: "drawings", label: "Owner Drawings" }),
  Object.freeze({ key: "loansPayable", label: "Loan Outstanding" }),
  Object.freeze({ key: "depositsReceivable", label: "Deposits Paid" }),
  Object.freeze({ key: "loanInterestPaid", label: "Interest Paid" }),
]);

/**
 * The position tiles, each either a figure or an admission that it could not be read.
 *
 * `status` is the screen's load state ("idle" | "loading" | "ready" | "failed"). Anything but
 * "ready" leaves every tile unknown: an idle screen has not asked yet, and a half-drawn figure from
 * nowhere is indistinguishable from a settled account.
 */
export const capitalPositionTiles = (position = null, { status = "ready" } = {}) => {
  const readable = status === "ready" && position && typeof position === "object";
  return POSITION_TILES.map((tile) => {
    // `Number.isFinite`, never `??` or `||`: a shop with no loan has a real 0 here and must see it.
    // An absent figure is weeded out before `Number`, which turns null and "" into a convincing 0.
    const sent = readable ? position[tile.key] : undefined;
    const raw = sent === null || sent === undefined || sent === "" ? Number.NaN : Number(sent);
    const known = Number.isFinite(raw);
    return {
      key: tile.key,
      label: tile.label,
      amount: known ? raw : null,
      unknown: !known,
      text: known ? null : CAPITAL_FIGURE_UNREADABLE,
    };
  });
};
