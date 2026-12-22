/**
 * The counter's weighing scale (23 Oct 2026): what the desktop app's scale reader heard, read as a
 * weight the POS can bill.
 *
 * The shop's scale is an iScale Smart Bluetooth scale. Its manual: Bluetooth SPP (a COM port on
 * Windows), 9600 bps 8N1, and once connected it sends its live weight over and over as plain
 * ASCII, "+001.250 kg". `src-tauri/src/weighing_scale.rs` only moves bytes and keeps the newest
 * characters; everything about what they mean is here, where it is testable.
 *
 * Rules the POS relies on:
 *   - Only a whole reading counts. The kept text ends wherever the last read stopped, so its last
 *     piece is usually half a reading and is ignored.
 *   - A weight is used only once it is steady: the same reading for `SCALE_STEADY_MS`. A fruit
 *     still swinging on the pan is never billed.
 *   - A scale that is off, unpaired, silent, sending rubbish or below zero is a state with words,
 *     never a weight of 0.
 *   - Adding an item takes a steady weight once. The same weight is not taken again for the next
 *     item until the scale shows a new steady weight (`SCALE_STEADY` reading ids); F6 reads the
 *     current steady weight whenever asked.
 *   - Weight is for items sold by the kg only. A piece, box or dozen item is never given a weight.
 *
 * Local only: a COM port is not the network, so none of this touches LOCAL_ONLY.
 */

import { isFixedComboLine } from "./combos.js";

export const SCALE_PORT_STORAGE_KEY = "froozerp.weighingScale.port";
/** The same reading for this long is a steady weight. */
export const SCALE_STEADY_MS = 700;
/** No byte for this long while connected: the scale has stopped sending. */
export const SCALE_SILENT_MS = 3000;
/** Two readings within this many kg are the same reading (the scale's own last digit). */
export const SCALE_SAME_KG = 0.002;
/** How long "Find scale" listens on one port before trying the next. */
export const SCALE_SEARCH_LISTEN_MS = 5000;

export const SCALE_STATES = Object.freeze({
  UNAVAILABLE: "unavailable",
  OFF: "off",
  CONNECTING: "connecting",
  WAITING: "waiting",
  SILENT: "silent",
  FAILED: "failed",
  RETRYING: "retrying",
  UNREADABLE: "unreadable",
  NEGATIVE: "negative",
  LIVE: "live",
});

const READING_WITH_UNIT = /([+-])?\s*(\d{1,5}(?:\.\d{1,4})?)\s*(kg|g|lb)\b/i;
const BARE_READING = /^([+-])?\s*(\d{1,5}(?:\.\d{1,4})?)$/;
const UNIT_TO_KG = { kg: 1, g: 0.001, lb: 0.45359237 };

const roundKg = (value) => Math.round(value * 1000) / 1000;

/** The readings in the kept text that are whole, oldest first. */
const wholeReadings = (text) => {
  const lines = text.split(/[\r\n]+/);
  // With line ends, the piece after the last one is still arriving (or is "" when the text ended
  // on a line end).
  if (lines.length > 1) return lines.slice(0, -1);
  // A scale that sends no line ends: each reading starts with its sign. The last piece is whole
  // only if it already has its unit.
  const pieces = text.split(/(?=[+-]\s*\d)/);
  const last = pieces.at(-1) || "";
  return /(kg|g|lb)\s*$/i.test(last) ? pieces : pieces.slice(0, -1);
};

/**
 * The newest whole reading in the text the scale sent:
 *   { status: "weight", kg, raw }      kg to 3 decimals, negative when the scale shows below zero
 *   { status: "unreadable", raw }       the newest whole piece is not a weight
 *   { status: "none" }                  nothing whole yet
 */
export const parseScaleText = (text) => {
  const value = typeof text === "string" ? text : "";
  const readings = wholeReadings(value);
  for (let index = readings.length - 1; index >= 0; index -= 1) {
    const raw = readings[index].trim();
    if (!raw) continue;
    const withUnit = READING_WITH_UNIT.exec(raw);
    const bare = withUnit ? null : BARE_READING.exec(raw);
    const match = withUnit || bare;
    if (!match) return { status: "unreadable", raw: raw.slice(0, 40) };
    const unit = String(withUnit?.[3] || "kg").toLowerCase();
    const amount = Number(match[2]) * (UNIT_TO_KG[unit] ?? 1);
    if (!Number.isFinite(amount)) return { status: "unreadable", raw: raw.slice(0, 40) };
    const kg = roundKg(match[1] === "-" ? -amount : amount);
    return { status: "weight", kg: Object.is(kg, -0) ? 0 : kg, raw };
  }
  return { status: "none" };
};

/**
 * What a port error means at the counter, in words the cashier can act on. Windows' own text
 * ("The semaphore timeout period has expired") stays in the app log, where the reader writes it.
 */
export const plainScaleError = (error, port = "the scale's port") => {
  const raw = typeof error === "string" ? error.trim() : "";
  const text = raw.toLowerCase();
  if (/semaphore timeout|os error 121|timed out/.test(text)) {
    return `The scale did not answer on ${port}. It may be OFF, too far away, or joined to another phone or computer by Bluetooth. If it is ON and near, ${port} may be the wrong one of its two ports: press Find scale in Settings > Weighing Scale.`;
  }
  if (/access is denied|os error 5\b|permission denied|busy/.test(text)) {
    return `${port} is being used by another program on this computer. Close it and the scale connects by itself.`;
  }
  if (/cannot find the file|os error 2\b|no such file|not found|element not found|os error 1168/.test(text)) {
    return `${port} is not on this computer any more. Pair the scale again in Windows Bluetooth settings (PIN 0111), then press Find scale.`;
  }
  if (/dropped/.test(text)) {
    return `The link to the scale on ${port} dropped. Check it is ON and in range.`;
  }
  if (/sent nothing for/.test(text)) {
    return `The scale on ${port} went quiet (OFF, asleep, or out of range). It connects again by itself as soon as it is ON.`;
  }
  return raw ? `The scale on ${port} is not working: ${raw}` : `The scale on ${port} is not working.`;
};

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

export const formatKg = (kg) => `${Number(kg).toLocaleString("en-IN", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} kg`;

/**
 * What the scale is doing, from the reader's status (`scale_status`), as words and at most one
 * weight. `steady` is the reducer state from `nextSteadiness`. Never a weight on any failure.
 */
export const describeScale = (status, steady = null) => {
  if (!status || typeof status !== "object") {
    return { state: SCALE_STATES.UNAVAILABLE, kg: null, steady: false, readingId: null, message: "The weighing scale works in the desktop app only." };
  }
  const port = typeof status.port_name === "string" && status.port_name ? status.port_name : "the scale's port";
  const nowMs = finite(status.now_ms) ?? Date.now();
  switch (status.status) {
    case "idle":
      return { state: SCALE_STATES.OFF, kg: null, steady: false, readingId: null, message: "Scale not connected. Connect it in Settings > Weighing Scale." };
    case "connecting":
      // A retry keeps the last reason, so the counter sees why it is still not connected.
      if (status.error && Number(status.attempts) > 1) {
        return { state: SCALE_STATES.RETRYING, kg: null, steady: false, readingId: null, message: `${plainScaleError(status.error, port)} Trying again…` };
      }
      return { state: SCALE_STATES.CONNECTING, kg: null, steady: false, readingId: null, message: `Connecting to the scale on ${port}…` };
    case "failed":
      if (status.retrying === true) {
        return { state: SCALE_STATES.RETRYING, kg: null, steady: false, readingId: null, message: `${plainScaleError(status.error, port)} Trying again by itself every few seconds.` };
      }
      return {
        state: SCALE_STATES.FAILED,
        kg: null,
        steady: false,
        readingId: null,
        message: `${plainScaleError(status.error, port)} Then press Connect or Find scale.`,
      };
    case "reading":
      break;
    default:
      return { state: SCALE_STATES.FAILED, kg: null, steady: false, readingId: null, message: `The scale reader said something unexpected ("${String(status.status)}").` };
  }
  const lastData = finite(status.last_data_at_ms);
  if (lastData === null) {
    return { state: SCALE_STATES.WAITING, kg: null, steady: false, readingId: null, message: `Connected to ${port}. Waiting for the scale to send a weight: check it is ON.` };
  }
  if (nowMs - lastData > SCALE_SILENT_MS) {
    return { state: SCALE_STATES.SILENT, kg: null, steady: false, readingId: null, message: "The scale stopped sending. Check it is ON and in range of this computer." };
  }
  const reading = parseScaleText(status.text);
  if (reading.status === "none") {
    return { state: SCALE_STATES.WAITING, kg: null, steady: false, readingId: null, message: `Connected to ${port}. Waiting for a whole reading…` };
  }
  if (reading.status === "unreadable") {
    return { state: SCALE_STATES.UNREADABLE, kg: null, steady: false, readingId: null, message: `The scale sent something that is not a weight ("${reading.raw}"). Is this the right port?` };
  }
  if (reading.kg < 0) {
    return { state: SCALE_STATES.NEGATIVE, kg: null, steady: false, readingId: null, message: `The scale shows below zero (${formatKg(reading.kg)}). Empty the pan and press its zero/tare key.` };
  }
  const isSteady = Boolean(steady && steady.steady && Math.abs(steady.kg - reading.kg) <= SCALE_SAME_KG);
  return {
    state: SCALE_STATES.LIVE,
    kg: reading.kg,
    steady: isSteady,
    readingId: isSteady ? steady.readingId : null,
    emptiedCount: Number.isInteger(steady?.emptiedCount) ? steady.emptiedCount : 0,
    message: isSteady ? `Scale: ${formatKg(reading.kg)}` : `Scale: ${formatKg(reading.kg)} (settling…)`,
  };
};

/** At or below this the pan counts as empty (a crate lifted off reads 0, or a few grams either way). */
export const SCALE_EMPTY_KG = 0.02;
/** How long the pan must stay empty to count as emptied: a crate nudged or lifted for a moment is not. */
export const SCALE_EMPTY_HOLD_MS = 500;

export const createSteadiness = () => ({ kg: null, since: null, steady: false, readingId: 0, emptySince: null, emptyCounted: false, emptiedCount: 0 });

/**
 * `emptiedCount` goes up by one each time the pan is emptied and stays empty for
 * `SCALE_EMPTY_HOLD_MS`. POS keeps the count at which it took a weight: a later weight with a
 * higher count is a new crate, which is added to the fruit's line; with the same count the pan
 * was never emptied, so the new weight is the whole lot and replaces the line.
 */
const foldEmptiness = (state, kg, nowMs) => {
  if (kg > SCALE_EMPTY_KG) {
    return state.emptySince === null && !state.emptyCounted ? state : { ...state, emptySince: null, emptyCounted: false };
  }
  if (state.emptyCounted) return state;
  if (state.emptySince === null) return { ...state, emptySince: nowMs };
  if (nowMs - state.emptySince >= SCALE_EMPTY_HOLD_MS) {
    return { ...state, emptyCounted: true, emptiedCount: (state.emptiedCount || 0) + 1 };
  }
  return state;
};

/**
 * One poll of the scale folded into the steadiness state. A reading that holds within
 * `SCALE_SAME_KG` for `SCALE_STEADY_MS` becomes steady, and each new steady weight gets a new
 * `readingId` (so a weight taken for one item is not taken again for the next).
 */
export const nextSteadiness = (previous, status) => {
  const state = previous || createSteadiness();
  const nowMs = finite(status?.now_ms) ?? Date.now();
  const lastData = finite(status?.last_data_at_ms);
  const reading = status?.status === "reading" && lastData !== null && nowMs - lastData <= SCALE_SILENT_MS
    ? parseScaleText(status.text)
    : { status: "none" };
  if (reading.status !== "weight") return { ...state, kg: null, since: null, steady: false };
  const folded = foldEmptiness({ emptySince: null, emptyCounted: false, emptiedCount: 0, ...state }, reading.kg, nowMs);
  if (folded.kg === null || Math.abs(reading.kg - folded.kg) > SCALE_SAME_KG) {
    return { ...folded, kg: reading.kg, since: nowMs, steady: false };
  }
  if (folded.steady) return folded;
  if (nowMs - folded.since >= SCALE_STEADY_MS) return { ...folded, steady: true, readingId: folded.readingId + 1 };
  return folded;
};

/** Sold by the kg: the only unit a scale weight is ever put on. */
export const isWeighedUnit = (unit) => String(unit || "").trim().toUpperCase() === "KG";

/**
 * The quantity a weight gives an item of `unit`, or null. `takenReadingId` is the steady weight
 * already used (pass null to read the current one regardless, as F6 does). Zero is no weight.
 */
export const scaleQuantityFor = (unit, view, takenReadingId = null) => {
  if (!isWeighedUnit(unit)) return null;
  if (!view || view.state !== SCALE_STATES.LIVE || !view.steady) return null;
  if (!(typeof view.kg === "number" && view.kg > 0)) return null;
  if (takenReadingId !== null && view.readingId === takenReadingId) return null;
  return roundKg(view.kg);
};

/**
 * The quantity a tap leaves on a cart line. A steady scale weight is the whole amount on the pan,
 * so a line that already exists is set to it, as F6 does (owner's choice, 30 Oct 2026). Adding it
 * billed the first weighing twice when more fruit joined a pan that was never emptied. A tap with
 * no weight still adds one unit.
 */
export const scaleLineQuantity = ({ existing = 0, added = 1, fromScale = false } = {}) => {
  if (fromScale) return roundKg(Number(added));
  return roundKg(Number(existing || 0) + Number(added));
};

/**
 * F8 or numpad + ("+ Add Weight"): the steady weight is added to what the line already has, for one fruit
 * weighed crate by crate (owner's ask, 3 Dec 2026). F6 and adding an item still *set* the line to
 * the pan, so a pan that was never emptied is not billed twice. The guard that keeps this one safe
 * is the reading id: a steady weight already used (by F6, by adding the item, or by an earlier add)
 * is refused until the scale settles on a new one, so pressing it twice on the same crate adds it
 * once. `reason` is one of NOT_KG, NOT_LIVE, EMPTY, SETTLING, SAME_READING.
 */
export const addScaleWeight = ({ unit, view, existing = 0, takenReadingId = null } = {}) => {
  if (!isWeighedUnit(unit)) return { ok: false, reason: "NOT_KG" };
  if (!view || view.state !== SCALE_STATES.LIVE) return { ok: false, reason: "NOT_LIVE" };
  if (!(typeof view.kg === "number" && view.kg > 0)) return { ok: false, reason: "EMPTY" };
  if (!view.steady) return { ok: false, reason: "SETTLING" };
  if (takenReadingId !== null && view.readingId === takenReadingId) return { ok: false, reason: "SAME_READING" };
  const number = Number(existing);
  const before = roundKg(Number.isFinite(number) && number > 0 ? number : 0);
  const added = roundKg(view.kg);
  return { ok: true, before, added, quantity: roundKg(before + added) };
};

/** What the counter reads after an add, in words: "Papaya: 3.250 kg + 2.800 kg = 6.050 kg". */
export const addedWeightMessage = (productName, result, view = null) => {
  const name = productName || "This item";
  if (result?.ok) return `${name}: ${formatKg(result.before)} + ${formatKg(result.added)} = ${formatKg(result.quantity)}.`;
  switch (result?.reason) {
    case "NOT_KG": return `${name} is not sold by the kg, so it takes no weight. Type its quantity.`;
    case "NOT_LIVE": return view?.message || "The scale is not sending a weight.";
    case "EMPTY": return "Nothing on the scale. Put the next crate on it, then press F8.";
    case "SETTLING": return "The weight is still settling. Press F8 again when it holds.";
    case "SAME_READING": return `This weight is already on ${name}. Put the next crate on the scale, then press F8.`;
    default: return `${name} could not take the weight. Type its quantity.`;
  }
};

/**
 * A kg line weighed crate by crate (owner's ask, 3 Dec 2026: 7 kg, then 8 kg, is 15 kg).
 *
 * A line is `base` (the crates already lifted off) plus whatever is on the pan now. So:
 *  - a new crate (`newCrate`: the pan was emptied since the last weight) or F8 (`add`) moves the
 *    line's quantity into `base` and adds the pan: 7 + 8 = 15;
 *  - the same pan weighed again (more fruit put on, never emptied) replaces only the pan's part:
 *    7 + 9 = 16, not 9 and not 7 + 8 + 9.
 * A `base` that no longer fits the line (a smaller quantity was typed over it) counts as 0, which
 * is the old rule: the pan is the whole amount.
 */
export const scaleLineAfterWeight = ({ existing = 0, base = 0, kg, newCrate = false, add = false } = {}) => {
  const have = roundKg(Math.max(Number(existing) || 0, 0));
  const weight = roundKg(Number(kg) || 0);
  if ((newCrate || add) && have > 0) return { quantity: roundKg(have + weight), base: have, added: weight };
  const kept = roundKg(Number(base) || 0);
  const usable = kept > 0 && kept < have ? kept : 0;
  return { quantity: roundKg(usable + weight), base: usable, added: weight };
};

/** True when the pan has been emptied since the weight POS last took (see `foldEmptiness`). */
export const panEmptiedSince = (view, takenEmptiedCount) => (
  Number.isInteger(takenEmptiedCount)
  && Number.isInteger(view?.emptiedCount)
  && view.emptiedCount > takenEmptiedCount
);

/**
 * The cart line F6 puts the weight on: the line whose quantity box has focus, or else the last
 * line sold by the kg that can take a weight. A fixed combo's line is priced by its combo and takes
 * no typed quantity, so it is never the target; choosing it used to report "1.250 kg from the
 * scale" while nothing on the bill changed.
 */
export const scaleTargetLine = (cart, focusedLineId = "") => {
  const lines = Array.isArray(cart) ? cart : [];
  const focused = focusedLineId ? lines.find((item) => item?.line_id === focusedLineId) : null;
  if (focused) return focused;
  return [...lines].reverse().find((item) => isWeighedUnit(item?.unit) && !isFixedComboLine(item)) || null;
};

const PORT_KIND_ORDER = { bluetooth: 0, unknown: 1, usb: 2, pci: 3 };

/** Ports in the order "Find scale" tries them: Bluetooth first, then the ones Windows cannot name. */
export const orderPortsForSearch = (ports) => (Array.isArray(ports) ? ports : [])
  .filter((port) => port && typeof port.port_name === "string" && port.port_name.trim())
  .slice()
  .sort((left, right) => (
    ((PORT_KIND_ORDER[left.kind] ?? 4) - (PORT_KIND_ORDER[right.kind] ?? 4))
    || left.port_name.localeCompare(right.port_name, "en", { numeric: true })
  ));

/**
 * Try each port until one sends a weight. Windows makes two COM ports for one Bluetooth device
 * and only one of them talks, so the owner should not have to guess. Every dependency is passed
 * in: `connect(port)`, `readStatus()`, `disconnect()` (the Tauri commands) and `wait(ms)`.
 * Answers { port, view } for the port that answered, or { port: null, tried, message }.
 */
export const findScalePort = async ({ ports, connect, readStatus, disconnect, wait, listenMs = SCALE_SEARCH_LISTEN_MS, stepMs = 250, onTry = null }) => {
  const ordered = orderPortsForSearch(ports);
  const tried = [];
  for (const port of ordered) {
    tried.push(port.port_name);
    onTry?.(port.port_name);
    try {
      await connect(port.port_name);
    } catch {
      continue;
    }
    for (let waited = 0; waited < listenMs; waited += stepMs) {
      await wait(stepMs);
      let status;
      try {
        status = await readStatus();
      } catch {
        break;
      }
      // A port that failed is retried by the reader forever; for the search it is a miss.
      if (status?.status === "failed") break;
      const reading = status?.status === "reading" ? parseScaleText(status.text) : { status: "none" };
      if (reading.status === "weight") return { port: port.port_name, tried };
    }
  }
  try {
    await disconnect();
  } catch {
    // Nothing was found either way; the message below says so.
  }
  return {
    port: null,
    tried,
    message: tried.length === 0
      ? "This computer has no serial ports. Pair the scale in Windows Bluetooth settings (PIN 0111), then try again."
      : `No scale answered on ${tried.join(", ")}. Check the scale is ON and paired in Windows Bluetooth settings (PIN 0111), then try again.`,
  };
};

/**
 * The port this computer should remember, or `null` to leave the saved one alone.
 *
 * 22 Dec 2026: the reader moves itself to another port when the saved one stops opening and
 * something else on this computer is sending weights (Windows renumbers a Bluetooth SPP device
 * after a re-pair). The move has to outlive the app, or every restart goes back to the dead port.
 * Only a port that is actually ANSWERING is remembered -- a port the reader is merely trying is
 * not yet known to be the scale.
 */
export const portToRemember = (status, savedPort) => {
  if (!status || typeof status !== "object") return null;
  if (status.status !== "reading") return null;
  const port = typeof status.port_name === "string" ? status.port_name.trim() : "";
  if (!port) return null;
  return port === String(savedPort || "").trim() ? null : port;
};

export const readSavedScalePort = (storage) => {
  try {
    const value = storage?.getItem(SCALE_PORT_STORAGE_KEY);
    return typeof value === "string" && value.trim() ? value.trim() : "";
  } catch {
    return "";
  }
};

export const saveScalePort = (storage, port) => {
  try {
    if (port) storage?.setItem(SCALE_PORT_STORAGE_KEY, port);
    else storage?.removeItem(SCALE_PORT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
};
