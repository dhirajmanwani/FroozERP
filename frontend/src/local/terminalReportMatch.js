/**
 * The card machine's own day against the app's own day.
 *
 * 22 Dec 2026, Dhiraj: the shop's HDFC machine is a **Mosambee SR600Mini** (TID 68362878). The
 * machine's maker has no public integration, so until they give one, nothing travels between the
 * machine and FroozERP by itself. What the shop can always get is the day's list of transactions
 * out of the bank's or the machine maker's app. This module reads that list and ticks it off
 * against the UPI and card payments the app recorded, so the two can be seen to agree -- or not.
 *
 * Three decisions worth knowing:
 *
 * - **A row that cannot be read is counted and named, never dropped.** A list silently short by
 *   two rows would make the shop's own books look wrong.
 * - **A reference beats an amount.** When both sides carry the bank's reference (RRN / UTR /
 *   approval code) that is the match; amount-and-time is the fallback, and it is one-to-one,
 *   nearest in time, so two bills of ₹500 cannot both claim the same ₹500 on the machine.
 * - **Nothing here changes a bill.** It is a comparison. What it finds is for a person to act on.
 */

const text = (value) => (value === null || value === undefined ? "" : String(value)).trim();

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** What each column of the machine's report is for. */
export const REPORT_ROLES = Object.freeze({
  AMOUNT: "amount",
  DATE: "date",
  TIME: "time",
  REFERENCE: "reference",
  MODE: "mode",
  STATUS: "status",
  TERMINAL: "terminal",
});

// The headings these reports actually use. Matched on a squashed, lower-cased heading, so
// "Txn Amount", "txn_amount" and "TXN AMOUNT" are one thing.
const ROLE_HEADINGS = Object.freeze({
  [REPORT_ROLES.AMOUNT]: ["amount", "txnamount", "transactionamount", "amountrs", "amountinr", "netamount", "grossamount", "billamount", "paidamount", "settlementamount"],
  [REPORT_ROLES.DATE]: ["date", "txndate", "transactiondate", "paymentdate", "datetime", "txndatetime", "transactiondatetime"],
  [REPORT_ROLES.TIME]: ["time", "txntime", "transactiontime", "paymenttime"],
  [REPORT_ROLES.REFERENCE]: ["rrn", "utr", "referenceno", "reference", "referencenumber", "txnid", "transactionid", "transactionreferenceno", "approvalcode", "authcode", "orderid", "upitransactionid", "bankreferenceno"],
  [REPORT_ROLES.MODE]: ["mode", "paymentmode", "txntype", "transactiontype", "cardtype", "paymenttype", "instrument"],
  [REPORT_ROLES.STATUS]: ["status", "txnstatus", "transactionstatus", "state"],
  [REPORT_ROLES.TERMINAL]: ["tid", "terminalid", "terminal", "deviceid", "mid"],
});

const squash = (value) => text(value).toLowerCase().replace(/[^a-z0-9]/g, "");

/** The delimiter a pasted report uses. Counted on the first line, because that is its heading. */
export const detectDelimiter = (firstLine) => {
  const line = String(firstLine || "");
  const counts = [["\t", 0], [",", 0], [";", 0], ["|", 0]].map(([character]) => [
    character,
    line.split(character).length - 1,
  ]);
  const best = counts.reduce((winner, entry) => (entry[1] > winner[1] ? entry : winner), ["\t", 0]);
  return best[1] > 0 ? best[0] : "\t";
};

/**
 * One line of a delimited file into its fields, honouring double quotes (a quoted field may hold
 * the delimiter, and `""` inside one is a literal quote).
 */
export const splitDelimitedLine = (line, delimiter) => {
  const fields = [];
  let field = "";
  let quoted = false;
  const value = String(line || "");
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quoted) {
      if (character === '"') {
        if (value[index + 1] === '"') { field += '"'; index += 1; } else quoted = false;
      } else field += character;
      continue;
    }
    if (character === '"') { quoted = true; continue; }
    if (character === delimiter) { fields.push(field); field = ""; continue; }
    field += character;
  }
  fields.push(field);
  return fields.map((entry) => entry.trim());
};

/** Which column holds what. A column the report does not carry is simply absent. */
export const detectReportColumns = (headings = []) => {
  const squashed = headings.map(squash);
  const columns = {};
  for (const [role, names] of Object.entries(ROLE_HEADINGS)) {
    const exact = squashed.findIndex((heading) => heading && names.includes(heading));
    const index = exact >= 0 ? exact : squashed.findIndex((heading) => heading && names.some((name) => heading.includes(name)));
    if (index >= 0 && !Object.values(columns).includes(index)) columns[role] = index;
  }
  return columns;
};

/**
 * An amount out of a report cell. `null` when the cell holds no number -- `Number("")` is 0, and a
 * row whose amount could not be read is not a row of nothing.
 */
export const readAmount = (value) => {
  const raw = text(value).replace(/[₹$\s]/g, "").replace(/,/g, "");
  if (!raw) return null;
  const negative = /^\(.*\)$/.test(raw) || raw.startsWith("-");
  const digits = raw.replace(/^\(|\)$/g, "").replace(/^[-+]/, "").replace(/(cr|dr|inr)$/i, "");
  if (!/^\d+(\.\d+)?$/.test(digits)) return null;
  const amount = Number(digits);
  if (!Number.isFinite(amount)) return null;
  return round2(negative ? -amount : amount);
};

const pad = (value) => String(value).padStart(2, "0");

/** A date cell to `YYYY-MM-DD`, or "". Day-first is assumed, as every Indian report writes it. */
export const readDateKey = (value) => {
  const raw = text(value);
  if (!raw) return "";
  const iso = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) return `${iso[1]}-${pad(iso[2])}-${pad(iso[3])}`;
  const dayFirst = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (dayFirst) {
    const year = dayFirst[3].length === 2 ? `20${dayFirst[3]}` : dayFirst[3];
    return `${year}-${pad(dayFirst[2])}-${pad(dayFirst[1])}`;
  }
  return "";
};

/** A time cell to minutes since midnight, or `null`. Handles 24-hour and "02:35 PM". */
export const readMinuteOfDay = (value) => {
  const raw = text(value).toUpperCase();
  const match = raw.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute > 59) return null;
  if (match[4] === "PM" && hour < 12) hour += 12;
  if (match[4] === "AM" && hour === 12) hour = 0;
  if (hour > 23) return null;
  return hour * 60 + minute;
};

/** A reference worth matching on: letters and digits only, and long enough to mean something. */
export const normalizeReference = (value) => {
  const cleaned = text(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length >= 6 ? cleaned : "";
};

const FAILED_WORDS = ["FAIL", "DECLIN", "CANCEL", "VOID", "REVERS", "TIMEOUT", "PENDING", "INCOMPLETE"];

/**
 * The machine's report as rows this module can work with.
 *
 * `problem` is set when the report cannot be used at all (no amount column); the screen then says
 * so and asks for a different file, rather than showing a milan of nothing.
 */
export const readTerminalReport = (reportText, { fallbackDate = "" } = {}) => {
  const lines = String(reportText || "").split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() !== "");
  if (lines.length === 0) return { ok: false, problem: "The report is empty. Paste the machine's list, or choose its file.", rows: [], columns: {}, unreadable: 0, headings: [] };
  const delimiter = detectDelimiter(lines[0]);
  const headings = splitDelimitedLine(lines[0], delimiter);
  const columns = detectReportColumns(headings);
  if (columns[REPORT_ROLES.AMOUNT] === undefined) {
    return {
      ok: false,
      problem: "No amount column was found in this report. The first line must be the headings, with one of them the amount.",
      rows: [],
      columns,
      unreadable: 0,
      headings,
    };
  }
  const rows = [];
  let unreadable = 0;
  for (let index = 1; index < lines.length; index += 1) {
    const fields = splitDelimitedLine(lines[index], delimiter);
    const cell = (role) => (columns[role] === undefined ? "" : text(fields[columns[role]]));
    const amount = readAmount(cell(REPORT_ROLES.AMOUNT));
    if (amount === null) { unreadable += 1; continue; }
    const dateCell = cell(REPORT_ROLES.DATE);
    const status = cell(REPORT_ROLES.STATUS);
    rows.push({
      line: index + 1,
      amount,
      dateKey: readDateKey(dateCell) || text(fallbackDate),
      minute: readMinuteOfDay(cell(REPORT_ROLES.TIME)) ?? readMinuteOfDay(dateCell),
      reference: normalizeReference(cell(REPORT_ROLES.REFERENCE)),
      mode: cell(REPORT_ROLES.MODE),
      status,
      terminal: cell(REPORT_ROLES.TERMINAL),
      failed: FAILED_WORDS.some((word) => status.toUpperCase().includes(word)),
    });
  }
  return { ok: true, problem: "", rows, columns, unreadable, headings };
};

const minuteOf = (payment) => {
  if (Number.isFinite(payment?.minute)) return payment.minute;
  return readMinuteOfDay(payment?.paidAt || payment?.payment_time || "");
};

/**
 * Tick the machine's rows off against the app's UPI and card payments.
 *
 * References first, then amount within `windowMinutes`, nearest in time, each side used once. A
 * row the machine says failed is set aside: the shop never took that money, so it is neither a
 * match nor a hole.
 */
export const matchTerminalPayments = ({
  reportRows = [],
  appPayments = [],
  windowMinutes = 20,
  tolerance = 0,
} = {}) => {
  const machine = (Array.isArray(reportRows) ? reportRows : []).map((row, index) => ({ ...row, key: `m${index}` }));
  const app = (Array.isArray(appPayments) ? appPayments : []).map((payment, index) => ({
    ...payment,
    key: `a${index}`,
    amount: round2(Number(payment?.amount || 0)),
    reference: normalizeReference(payment?.reference || payment?.reference_number || ""),
    minute: minuteOf(payment),
    cancelled: payment?.cancelled === true || String(payment?.saleStatus || "").toUpperCase() === "CANCELLED",
  }));
  const failed = machine.filter((row) => row.failed);
  const live = machine.filter((row) => !row.failed);
  const takenMachine = new Set();
  const takenApp = new Set();
  const matched = [];
  const pair = (machineRow, appPayment, how) => {
    takenMachine.add(machineRow.key);
    takenApp.add(appPayment.key);
    matched.push({ machine: machineRow, app: appPayment, how, difference: round2(machineRow.amount - appPayment.amount) });
  };
  for (const row of live) {
    if (!row.reference) continue;
    const hit = app.find((payment) => !takenApp.has(payment.key) && payment.reference && payment.reference === row.reference);
    if (hit) pair(row, hit, "reference");
  }
  for (const row of live) {
    if (takenMachine.has(row.key)) continue;
    const candidates = app
      .filter((payment) => !takenApp.has(payment.key) && Math.abs(payment.amount - row.amount) <= tolerance)
      .map((payment) => ({
        payment,
        gap: Number.isFinite(payment.minute) && Number.isFinite(row.minute) ? Math.abs(payment.minute - row.minute) : null,
      }))
      .filter((entry) => entry.gap === null || entry.gap <= windowMinutes)
      .sort((left, right) => (left.gap ?? Number.MAX_SAFE_INTEGER) - (right.gap ?? Number.MAX_SAFE_INTEGER));
    if (candidates.length) pair(row, candidates[0].payment, "amount");
  }
  const onlyInMachine = live.filter((row) => !takenMachine.has(row.key));
  const onlyInApp = app.filter((payment) => !takenApp.has(payment.key));
  const sum = (rows, read) => round2(rows.reduce((total, row) => total + Number(read(row) || 0), 0));
  return {
    matched,
    onlyInMachine,
    onlyInApp,
    failed,
    totals: {
      machine: sum(live, (row) => row.amount),
      app: sum(app, (payment) => payment.amount),
      matched: sum(matched, (entry) => entry.app.amount),
      onlyInMachine: sum(onlyInMachine, (row) => row.amount),
      onlyInApp: sum(onlyInApp, (payment) => payment.amount),
      failed: sum(failed, (row) => row.amount),
    },
  };
};

/** One sentence for the top of the card. Never "everything agrees" unless it does. */
export const terminalMatchSummary = (result, { unreadable = 0 } = {}) => {
  if (!result) return "";
  const parts = [];
  parts.push(`${result.matched.length} of ${result.matched.length + result.onlyInMachine.length} machine entries matched a bill.`);
  if (result.onlyInMachine.length) parts.push(`${result.onlyInMachine.length} on the machine with no bill here.`);
  if (result.onlyInApp.length) parts.push(`${result.onlyInApp.length} bill payments the machine's list does not show.`);
  if (result.failed.length) parts.push(`${result.failed.length} failed on the machine, left out.`);
  if (unreadable) parts.push(`${unreadable} line(s) could not be read and are not counted.`);
  if (!result.onlyInMachine.length && !result.onlyInApp.length && !unreadable) parts.push("The day agrees.");
  return parts.join(" ");
};
