/**
 * Capital, drawings, loans and deposits: the judgements the screen makes before it draws.
 *
 * Two things are tested here that have cost real money elsewhere in this app:
 *
 *   * **A figure that was not read is not a zero.** `Loan Outstanding ₹0.00` on a failed load reads
 *     as a cleared loan. Every tile must be able to say it does not know.
 *   * **A real zero survives.** The opposite mistake: `??` and `||` swallow 0, and a shop with no
 *     loan genuinely owes nothing and must see that said.
 *
 * The type table is also read against `backend/capitalEntries.js` as source text, the convention the
 * other suites here use, because this file mirrors the server's own six documents and a silent
 * drift between them means the form offers a type the server refuses.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CAPITAL_ENTRY_TYPES,
  CAPITAL_FIGURE_UNREADABLE,
  capitalDraftRefusal,
  capitalEntryAllowsInterest,
  capitalEntryPayload,
  capitalEntryType,
  capitalEntryTypeChoices,
  capitalEntryTypeLabel,
  capitalPartyLabel,
  capitalPositionTiles,
  isCapitalEntryCancelled,
} from "./capitalEntries.js";

const backendSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "backend", "capitalEntries.js"),
  "utf8",
);

const fullPosition = {
  capitalIntroduced: 500000,
  drawings: 125000,
  loansPayable: 200000,
  depositsReceivable: 50000,
  loanInterestPaid: 9500,
};

// ---------------------------------------------------------------------------
// The six documents, against the server's own list
// ---------------------------------------------------------------------------

test("the mirrored type table is exactly the server's, with the server's labels", () => {
  const keys = [...backendSource.matchAll(/^ {2}([A-Z_]+): \{$/gm)].map(([, key]) => key);
  assert.equal(keys.length, 6, "guard against a silently truncated parse of backend/capitalEntries.js");
  assert.deepEqual(CAPITAL_ENTRY_TYPES.map((type) => type.value), keys);

  for (const type of CAPITAL_ENTRY_TYPES) {
    const block = backendSource.slice(backendSource.indexOf(`  ${type.value}: {`));
    const labels = block.match(/label: "([^"]+)"/);
    const party = block.match(/partyLabel: "([^"]+)"/);
    assert.equal(type.label, labels[1], `${type.value} label has drifted from the server's`);
    assert.equal(type.partyLabel, party[1], `${type.value} party label has drifted from the server's`);
  }
});

test("only a loan repayment may carry interest", () => {
  // The server refuses interest on anything else, so an interest box drawn anywhere else could only
  // produce a refusal that loses the whole entry.
  const allowed = CAPITAL_ENTRY_TYPES.filter((type) => type.allowsInterest).map((type) => type.value);
  assert.deepEqual(allowed, ["LOAN_REPAID"]);
  assert.equal(capitalEntryAllowsInterest("LOAN_REPAID"), true);
  assert.equal(capitalEntryAllowsInterest("loan_repaid"), true, "the form's value may arrive in any case");
  assert.equal(capitalEntryAllowsInterest("LOAN_RECEIVED"), false);
  assert.equal(capitalEntryAllowsInterest(""), false);
  assert.equal(capitalEntryAllowsInterest(undefined), false);
});

test("an unknown type is named, never guessed into a default", () => {
  assert.equal(capitalEntryType("NOT_A_TYPE"), null);
  assert.equal(capitalEntryType(null), null);
  assert.equal(capitalEntryTypeLabel("NOT_A_TYPE"), "NOT_A_TYPE", "an unknown type shows as itself, not as another type");
});

test("the party box is named after what the entry is", () => {
  assert.equal(capitalPartyLabel("LOAN_RECEIVED"), "Who gave the loan");
  assert.equal(capitalPartyLabel("DRAWINGS"), "Who took it");
  assert.equal(capitalPartyLabel("DEPOSIT_REFUNDED"), "Who returned it");
  // Not one of the six types' wording: a loan question over a drawings entry is worse than a plain
  // label.
  assert.equal(capitalPartyLabel(""), "Who this is with");
});

test("the dropdown takes the server's wording and offers no type the server does not list", () => {
  const choices = capitalEntryTypeChoices({
    CAPITAL_IN: { label: "Paisa Daala", partyLabel: "Kisne daala" },
    DRAWINGS: { label: "Owner Drawings", partyLabel: "Who took it" },
  });
  assert.deepEqual(choices.map((choice) => choice.value), ["CAPITAL_IN", "DRAWINGS"]);
  assert.equal(choices[0].label, "Paisa Daala");
  assert.equal(choices[0].partyLabel, "Kisne daala");
});

test("before the first response, every type is offered", () => {
  // The form is drawable before `GET /capital-entries` answers; an empty dropdown looks broken.
  assert.equal(capitalEntryTypeChoices(null).length, 6);
  assert.equal(capitalEntryTypeChoices().length, 6);
});

// ---------------------------------------------------------------------------
// The draft
// ---------------------------------------------------------------------------

test("a draft is refused for the same reasons the server refuses it", () => {
  assert.match(capitalDraftRefusal({}).message, /Choose what this entry is/);
  assert.equal(capitalDraftRefusal({}).field, "capital-type");
  assert.match(capitalDraftRefusal({ entry_type: "CAPITAL_IN", amount: "" }).message, /how much money moved/);
  assert.match(capitalDraftRefusal({ entry_type: "CAPITAL_IN", amount: "0" }).message, /how much money moved/);
  assert.match(capitalDraftRefusal({ entry_type: "CAPITAL_IN", amount: "-5" }).message, /how much money moved/);
  assert.match(
    capitalDraftRefusal({ entry_type: "LOAN_RECEIVED", amount: "1000", interest_amount: "50" }).message,
    /Interest belongs only on a loan repayment/,
  );
  assert.equal(capitalDraftRefusal({ entry_type: "LOAN_REPAID", amount: "1000", interest_amount: "50" }).message, "");
  assert.equal(capitalDraftRefusal({ entry_type: "CAPITAL_IN", amount: "1000" }).message, "");
});

test("interest is sent only on the type that may carry it", () => {
  // Typing interest, then changing the type, must not smuggle it through: the server would refuse
  // the whole entry over a box the person can no longer see.
  const payload = capitalEntryPayload({ entry_type: "DEPOSIT_PAID", amount: "1000", interest_amount: "50" });
  assert.equal(payload.interest_amount, 0);
  assert.equal(capitalEntryPayload({ entry_type: "LOAN_REPAID", amount: "1000", interest_amount: "50" }).interest_amount, 50);
  assert.equal(capitalEntryPayload({ entry_type: "LOAN_REPAID", amount: "1000", interest_amount: "" }).interest_amount, 0);
  assert.equal(payload.payment_mode, "CASH", "a draft with no mode chosen still goes as cash, as the server defaults it");
  assert.equal(capitalEntryPayload({ entry_type: "capital_in", amount: "1" }).entry_type, "CAPITAL_IN");
});

test("a cancelled row is recognised whatever the status column says", () => {
  assert.equal(isCapitalEntryCancelled({ entry_status: "CANCELLED" }), true);
  assert.equal(isCapitalEntryCancelled({ entry_status: "cancelled" }), true);
  assert.equal(isCapitalEntryCancelled({ entry_status: "ACTIVE" }), false);
  // A row saved before the column existed, or one the sync has not filled, counts as live -- the
  // server's own `COALESCE(entry_status, 'ACTIVE')` reads it the same way.
  assert.equal(isCapitalEntryCancelled({}), false);
  assert.equal(isCapitalEntryCancelled(null), false);
});

// ---------------------------------------------------------------------------
// The position tiles: the rule this file exists for
// ---------------------------------------------------------------------------

test("the tiles are the five figures the owner reads, in order", () => {
  const tiles = capitalPositionTiles(fullPosition, { status: "ready" });
  assert.deepEqual(tiles.map((tile) => tile.label), [
    "Capital Introduced",
    "Owner Drawings",
    "Loan Outstanding",
    "Deposits Paid",
    "Interest Paid",
  ]);
  assert.deepEqual(tiles.map((tile) => tile.amount), [500000, 125000, 200000, 50000, 9500]);
  assert.ok(tiles.every((tile) => tile.unknown === false));
});

test("a failed load says so on every tile and never shows a zero", () => {
  for (const status of ["failed", "idle", "loading"]) {
    const tiles = capitalPositionTiles(null, { status });
    assert.ok(tiles.every((tile) => tile.unknown === true), `${status} must leave every tile unknown`);
    assert.ok(tiles.every((tile) => tile.amount === null), `${status} must not invent a figure`);
    assert.ok(tiles.every((tile) => tile.text === CAPITAL_FIGURE_UNREADABLE));
  }
});

test("a position that arrived with the load failed is still not shown", () => {
  // The last good position may still be in state when a later refresh fails. Showing it under a
  // failure banner is the worst of both: a figure that looks current and is not.
  const tiles = capitalPositionTiles(fullPosition, { status: "failed" });
  assert.ok(tiles.every((tile) => tile.unknown === true));
});

test("a missing or unusable figure is unknown, not zero", () => {
  const tiles = capitalPositionTiles({ capitalIntroduced: 100, loansPayable: null, depositsReceivable: "abc" }, { status: "ready" });
  const byKey = new Map(tiles.map((tile) => [tile.key, tile]));
  assert.equal(byKey.get("capitalIntroduced").amount, 100);
  // `Number(null)` is 0 and `Number("abc")` is NaN; neither may reach a tile as a rupee figure.
  assert.equal(byKey.get("loansPayable").unknown, true);
  assert.equal(byKey.get("depositsReceivable").unknown, true);
  assert.equal(byKey.get("drawings").unknown, true, "a key the server did not send is unknown");
});

test("a real zero is shown as a zero", () => {
  // The opposite mistake, and the one `??`/`||` makes: a shop with no loan owes nothing, and that
  // is a fact worth printing rather than hiding behind a dash.
  const tiles = capitalPositionTiles({ ...fullPosition, loansPayable: 0, loanInterestPaid: 0 }, { status: "ready" });
  const byKey = new Map(tiles.map((tile) => [tile.key, tile]));
  assert.equal(byKey.get("loansPayable").amount, 0);
  assert.equal(byKey.get("loansPayable").unknown, false);
  assert.equal(byKey.get("loanInterestPaid").amount, 0);
  assert.equal(byKey.get("loanInterestPaid").unknown, false);
});

test("a deposit refunded beyond what was paid shows the negative, not a floor of zero", () => {
  // The server nets deposits, so a refund recorded without its matching payment leaves the balance
  // below zero. That is a bookkeeping error the owner needs to see, not one to tidy away.
  const tiles = capitalPositionTiles({ ...fullPosition, depositsReceivable: -2500 }, { status: "ready" });
  assert.equal(tiles.find((tile) => tile.key === "depositsReceivable").amount, -2500);
});

test("the strings are frozen, because two screens read them", () => {
  assert.throws(() => { CAPITAL_ENTRY_TYPES[0].label = "Something else"; });
});
