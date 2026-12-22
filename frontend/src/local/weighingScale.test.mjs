import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  addScaleWeight,
  addedWeightMessage,
  panEmptiedSince,
  scaleLineAfterWeight,
  SCALE_SILENT_MS,
  SCALE_STATES,
  SCALE_STEADY_MS,
  createSteadiness,
  describeScale,
  findScalePort,
  isWeighedUnit,
  nextSteadiness,
  orderPortsForSearch,
  parseScaleText,
  plainScaleError,
  portToRemember,
  readSavedScalePort,
  saveScalePort,
  scaleLineQuantity,
  scaleQuantityFor,
  scaleTargetLine,
} from "./weighingScale.js";

const reading = (text, { now = 10_000, lastData = now - 100, port = "COM5" } = {}) => ({
  status: "reading", port_name: port, text, bytes_read: text.length, last_data_at_ms: lastData, now_ms: now, error: null,
});

test("parse: the newest whole reading, as the iScale manual prints it", () => {
  assert.deepEqual(parseScaleText("+001.250 kg\r\n"), { status: "weight", kg: 1.25, raw: "+001.250 kg" });
  // The kept text usually ends mid-reading: that half is ignored, the one before it counts.
  assert.equal(parseScaleText("+001.250 kg\r\n+001.3").kg, 1.25);
  assert.equal(parseScaleText("+000.980 kg\r\n+001.250 kg\r\n").kg, 1.25, "newest first");
  assert.deepEqual(parseScaleText("+001.2"), { status: "none" }, "half a reading is no reading");
  assert.deepEqual(parseScaleText(""), { status: "none" });
  assert.deepEqual(parseScaleText(null), { status: "none" });
});

test("parse: no line ends, grams, a bare number, below zero, and rubbish", () => {
  assert.equal(parseScaleText("+001.250 kg+001.260 kg+001.2").kg, 1.26, "split on the sign when there are no line ends");
  assert.equal(parseScaleText("+001.250 kg+001.260 kg").kg, 1.26, "a last piece with its unit is whole");
  assert.equal(parseScaleText("+1250 g\r\n").kg, 1.25);
  assert.equal(parseScaleText("ST,GS,+001.500kg\r\n").kg, 1.5, "status letters around the reading are fine");
  assert.equal(parseScaleText("002.000\r\n").kg, 2, "a bare number is kg");
  assert.equal(parseScaleText("-000.120 kg\r\n").kg, -0.12);
  assert.equal(parseScaleText("+000.000 kg\r\n").kg, 0);
  assert.equal(Object.is(parseScaleText("-000.000 kg\r\n").kg, -0), false, "minus zero is zero");
  assert.deepEqual(parseScaleText("hello there\r\n"), { status: "unreadable", raw: "hello there" });
});

test("describe: every way the scale can fail is words, never a weight of zero", () => {
  const cases = [
    [null, SCALE_STATES.UNAVAILABLE],
    [{ status: "idle" }, SCALE_STATES.OFF],
    [{ status: "connecting", port_name: "COM5" }, SCALE_STATES.CONNECTING],
    [{ status: "failed", port_name: "COM5", error: "COM5 could not be opened: Access is denied." }, SCALE_STATES.FAILED],
    [{ status: "reading", port_name: "COM5", text: "", last_data_at_ms: null, now_ms: 1 }, SCALE_STATES.WAITING],
    [reading("+001.250 kg\r\n", { now: 10_000, lastData: 10_000 - SCALE_SILENT_MS - 1 }), SCALE_STATES.SILENT],
    [reading("+001.2"), SCALE_STATES.WAITING],
    [reading("garbage\r\n"), SCALE_STATES.UNREADABLE],
    [reading("-000.120 kg\r\n"), SCALE_STATES.NEGATIVE],
    [{ status: "weird" }, SCALE_STATES.FAILED],
  ];
  for (const [status, state] of cases) {
    const view = describeScale(status);
    assert.equal(view.state, state, JSON.stringify(status));
    assert.equal(view.kg, null, `${state} carries no weight`);
    assert.ok(view.message.length > 10, `${state} says why`);
  }
  assert.match(describeScale({ status: "failed", port_name: "COM5", error: "COM5 could not be opened: Access is denied." }).message, /COM5 is being used by another program/);
});

test("steadiness: the same reading for long enough is steady, a swinging one never is", () => {
  let steady = createSteadiness();
  steady = nextSteadiness(steady, reading("+001.250 kg\r\n", { now: 1000 }));
  assert.equal(describeScale(reading("+001.250 kg\r\n", { now: 1000 }), steady).steady, false, "first sight is not steady");
  steady = nextSteadiness(steady, reading("+001.251 kg\r\n", { now: 1000 + SCALE_STEADY_MS - 1 }));
  assert.equal(steady.steady, false);
  steady = nextSteadiness(steady, reading("+001.250 kg\r\n", { now: 1000 + SCALE_STEADY_MS }));
  assert.equal(steady.steady, true, "within the last digit, held long enough");
  assert.equal(steady.readingId, 1);
  const view = describeScale(reading("+001.250 kg\r\n", { now: 1000 + SCALE_STEADY_MS }), steady);
  assert.deepEqual([view.state, view.kg, view.steady, view.readingId], [SCALE_STATES.LIVE, 1.25, true, 1]);
  assert.equal(view.message, "Scale: 1.250 kg");

  // Taken off and a new fruit put on: a new steady weight gets a new id.
  steady = nextSteadiness(steady, reading("+000.000 kg\r\n", { now: 3000 }));
  assert.equal(steady.steady, false);
  steady = nextSteadiness(steady, reading("+000.000 kg\r\n", { now: 3000 + SCALE_STEADY_MS }));
  steady = nextSteadiness(steady, reading("+000.640 kg\r\n", { now: 5000 }));
  steady = nextSteadiness(steady, reading("+000.640 kg\r\n", { now: 5000 + SCALE_STEADY_MS }));
  assert.deepEqual([steady.kg, steady.steady, steady.readingId], [0.64, true, 3]);

  // A silent scale clears it.
  const silent = nextSteadiness(steady, reading("+000.640 kg\r\n", { now: 20_000, lastData: 20_000 - SCALE_SILENT_MS - 1 }));
  assert.deepEqual([silent.kg, silent.steady], [null, false]);
});

test("quantity: only kg items, only a steady weight above zero, and each weight once on adding", () => {
  const live = { state: SCALE_STATES.LIVE, kg: 1.2504, steady: true, readingId: 4 };
  assert.equal(scaleQuantityFor("KG", live), 1.25);
  assert.equal(scaleQuantityFor("kg", live), 1.25);
  for (const unit of ["PIECE", "BOX", "DOZEN", "", null]) assert.equal(scaleQuantityFor(unit, live), null, `${unit} is never weighed`);
  assert.equal(scaleQuantityFor("KG", { ...live, steady: false }), null, "settling is not a weight");
  assert.equal(scaleQuantityFor("KG", { ...live, kg: 0 }), null, "an empty pan is not a weight");
  assert.equal(scaleQuantityFor("KG", { ...live, state: SCALE_STATES.SILENT }), null);
  assert.equal(scaleQuantityFor("KG", live, 4), null, "the weight already taken for the last item is not taken again");
  assert.equal(scaleQuantityFor("KG", live, 3), 1.25);
  assert.equal(scaleQuantityFor("KG", null), null);
  assert.equal(isWeighedUnit(" kg "), true);
});

test("find scale: Bluetooth ports first, the first one that sends a weight wins, and a miss says what to do", async () => {
  assert.deepEqual(orderPortsForSearch([
    { port_name: "COM10", kind: "usb" }, { port_name: "COM4", kind: "unknown" }, { port_name: "COM3", kind: "bluetooth" }, { port_name: "" }, null,
  ]).map((port) => port.port_name), ["COM3", "COM4", "COM10"]);

  // COM4 opens but stays silent (Windows' incoming port); COM5 talks.
  let current = null;
  const connected = [];
  const deps = {
    connect: async (port) => { current = port; connected.push(port); },
    readStatus: async () => (current === "COM5" ? reading("+000.500 kg\r\n") : { status: "reading", port_name: current, text: "", last_data_at_ms: null, now_ms: 1 }),
    disconnect: async () => { current = null; },
    wait: async () => {},
    listenMs: 1000,
  };
  const found = await findScalePort({ ...deps, ports: [{ port_name: "COM4", kind: "unknown" }, { port_name: "COM5", kind: "unknown" }] });
  assert.deepEqual(found, { port: "COM5", tried: ["COM4", "COM5"] });
  assert.equal(current, "COM5", "left connected to the scale it found");

  const failing = { ...deps, connect: async (port) => { connected.push(port); throw new Error("Access is denied"); } };
  const none = await findScalePort({ ...failing, ports: [{ port_name: "COM7", kind: "pci" }] });
  assert.equal(none.port, null);
  assert.match(none.message, /No scale answered on COM7/);
  assert.match((await findScalePort({ ...deps, ports: [] })).message, /no serial ports/);
});

test("saved port: per computer, and a storage that throws is not a crash", () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) };
  assert.equal(readSavedScalePort(storage), "");
  assert.equal(saveScalePort(storage, "COM5"), true);
  assert.equal(readSavedScalePort(storage), "COM5");
  saveScalePort(storage, "");
  assert.equal(readSavedScalePort(storage), "");
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  assert.equal(readSavedScalePort(broken), "");
  assert.equal(saveScalePort(broken, "COM5"), false);
});

test("errors: Windows' words become what to do, and a reader that is retrying says so", () => {
  assert.match(plainScaleError("COM12 could not be opened: The semaphore timeout period has expired.", "COM12"), /did not answer on COM12.*another phone or computer.*press Find scale/);
  assert.match(plainScaleError("COM12 could not be opened: Access is denied.", "COM12"), /being used by another program/);
  assert.match(plainScaleError("COM9 could not be opened: The system cannot find the file specified.", "COM9"), /not on this computer any more.*PIN 0111/);
  assert.match(plainScaleError("The link to the scale on COM12 dropped: broken pipe", "COM12"), /dropped.*ON and in range/);
  assert.match(plainScaleError("The scale on COM12 sent nothing for 6 seconds (link lost)", "COM12"), /went quiet.*connects again by itself/);
  assert.equal(plainScaleError("something new", "COM3"), "The scale on COM3 is not working: something new");
  assert.equal(plainScaleError(null, "COM3"), "The scale on COM3 is not working.");

  const retrying = describeScale({ status: "failed", retrying: true, attempts: 4, port_name: "COM12", error: "COM12 could not be opened: The semaphore timeout period has expired." });
  assert.equal(retrying.state, SCALE_STATES.RETRYING);
  assert.equal(retrying.kg, null);
  assert.match(retrying.message, /did not answer on COM12.*Trying again by itself/);
  const again = describeScale({ status: "connecting", attempts: 5, port_name: "COM12", error: "COM12 could not be opened: The semaphore timeout period has expired." });
  assert.equal(again.state, SCALE_STATES.RETRYING, "between tries it still says why");
  assert.equal(describeScale({ status: "connecting", attempts: 1, port_name: "COM12" }).state, SCALE_STATES.CONNECTING);
  const stopped = describeScale({ status: "failed", retrying: false, port_name: "COM12", error: "COM12 could not be opened: Access is denied." });
  assert.equal(stopped.state, SCALE_STATES.FAILED);
  assert.match(stopped.message, /Then press Connect or Find scale/);
});

test("scaleTargetLine: the focused line first, else the last kg line that can take a weight", () => {
  const cart = [
    { line_id: "a", unit: "KG", product_name: "Apple" },
    { line_id: "b", unit: "PIECE", product_name: "Pineapple" },
    { line_id: "c", unit: "KG", product_name: "Orange", combo_line_key: "J1", combo_type: "FIXED" },
  ];
  assert.equal(scaleTargetLine(cart, "").line_id, "a", "a fixed combo's line is never the target");
  assert.equal(scaleTargetLine(cart, "b").line_id, "b", "the focused line, even a piece line (it is told why not)");
  assert.equal(scaleTargetLine([...cart, { line_id: "d", unit: "kg", combo_line_key: "C1", combo_type: "CUSTOM" }], "").line_id, "d", "a customer's-choice combo line takes a typed weight");
  assert.equal(scaleTargetLine([{ line_id: "b", unit: "PIECE" }], ""), null);
  assert.equal(scaleTargetLine(null), null);
});

test("POS-8: a scale weight sets the line to the pan's weight; a plain tap adds one", () => {
  // 1.200 kg of apples billed, more apples join the pan, it now reads 1.500 kg: the line is 1.5.
  assert.equal(scaleLineQuantity({ existing: 1.2, added: 1.5, fromScale: true }), 1.5);
  assert.equal(scaleLineQuantity({ existing: 0, added: 1.25, fromScale: true }), 1.25, "a new line takes the weight");
  assert.equal(scaleLineQuantity({ existing: 2, added: 1, fromScale: false }), 3, "no weight: one more unit, as before");
  assert.equal(scaleLineQuantity({ existing: 0.89, added: 1, fromScale: false }), 1.89, "3 decimals, no float tail");
});

test("F8 adds the next crate's steady weight to the same item, and one crate counts once", () => {
  const crateTwo = { state: SCALE_STATES.LIVE, kg: 2.8, steady: true, readingId: 7, message: "Scale: 2.800 kg" };
  const added = addScaleWeight({ unit: "KG", view: crateTwo, existing: 3.25, takenReadingId: 6 });
  assert.deepEqual(added, { ok: true, before: 3.25, added: 2.8, quantity: 6.05 });
  assert.equal(addedWeightMessage("Papaya", added), "Papaya: 3.250 kg + 2.800 kg = 6.050 kg.");
  // Pressed again on the same crate: the reading was already used.
  const again = addScaleWeight({ unit: "KG", view: crateTwo, existing: 6.05, takenReadingId: 7 });
  assert.deepEqual(again, { ok: false, reason: "SAME_READING" });
  assert.match(addedWeightMessage("Papaya", again), /already on Papaya\. Put the next crate on the scale/);
  // Three decimals, no float dust: 0.1 + 0.2 kg is 0.3 kg.
  assert.equal(addScaleWeight({ unit: "KG", view: { ...crateTwo, kg: 0.2 }, existing: "0.1" }).quantity, 0.3);
  // A line with no usable quantity starts from zero.
  assert.equal(addScaleWeight({ unit: "KG", view: crateTwo, existing: "" }).quantity, 2.8);
});

test("F8 refuses, in words, anything that is not a steady weight on a kg item", () => {
  const live = { state: SCALE_STATES.LIVE, kg: 1.5, steady: true, readingId: 2 };
  assert.equal(addScaleWeight({ unit: "PIECE", view: live }).reason, "NOT_KG");
  assert.equal(addScaleWeight({ unit: "KG", view: { ...live, steady: false } }).reason, "SETTLING");
  assert.equal(addScaleWeight({ unit: "KG", view: { ...live, kg: 0 } }).reason, "EMPTY");
  const off = { state: SCALE_STATES.SILENT, kg: null, steady: false, message: "The scale stopped sending." };
  const refused = addScaleWeight({ unit: "KG", view: off });
  assert.equal(refused.reason, "NOT_LIVE");
  assert.equal(addedWeightMessage("Papaya", refused, off), "The scale stopped sending.");
  assert.match(addedWeightMessage("Kiwi", { ok: false, reason: "NOT_KG" }), /Kiwi is not sold by the kg/);
  assert.match(addedWeightMessage("Kiwi", { ok: false, reason: "SETTLING" }), /Press F8 again/);
  assert.match(addedWeightMessage("Kiwi", { ok: false, reason: "REFUSED" }), /could not take the weight/);
});

const pan = (kg, nowMs) => ({ status: "reading", port_name: "COM12", text: `+${kg.toFixed(3).padStart(7, "0")} kg\r\n`, last_data_at_ms: nowMs, now_ms: nowMs });
const fold = (state, readings) => readings.reduce((current, [kg, at]) => nextSteadiness(current, pan(kg, at)), state);

test("a crate lifted off and the pan left empty counts once; a nudge does not count", () => {
  let state = fold(createSteadiness(), [[7, 0], [7, 800]]);
  assert.equal(state.steady, true);
  assert.equal(state.emptiedCount, 0);
  // Lifted for 300 ms and put back: not emptied.
  state = fold(state, [[0, 1000], [0, 1300], [7, 1400], [7, 2300]]);
  assert.equal(state.emptiedCount, 0);
  // Taken off, empty for 600 ms: emptied once, however long it then stays empty.
  state = fold(state, [[0, 3000], [0, 3600], [0, 5000], [0, 9000]]);
  assert.equal(state.emptiedCount, 1);
  // A few grams below zero is empty too; the next crate starts a new count.
  state = fold(state, [[8, 10000], [8, 10800], [-0.01, 11000], [-0.005, 11600]]);
  assert.equal(state.emptiedCount, 2);
});

test("7 kg then, after the pan is emptied, 8 kg of the same fruit gives 15 kg", () => {
  let state = fold(createSteadiness(), [[7, 0], [7, 800]]);
  const first = describeScale(pan(7, 800), state);
  assert.equal(first.steady, true);
  let line = scaleLineAfterWeight({ existing: 0, kg: 7 });
  assert.deepEqual(line, { quantity: 7, base: 0, added: 7 });
  const takenEmpties = first.emptiedCount;
  // Crate off, next crate on: added.
  state = fold(state, [[0, 2000], [0, 2600], [8, 3000], [8, 3800]]);
  const second = describeScale(pan(8, 3800), state);
  assert.equal(panEmptiedSince(second, takenEmpties), true);
  line = scaleLineAfterWeight({ existing: line.quantity, base: line.base, kg: 8, newCrate: true });
  assert.deepEqual(line, { quantity: 15, base: 7, added: 8 });
  // A few more papayas on crate 2, never emptied: only the pan's part changes, 7 + 9 = 16.
  state = fold(state, [[9, 4000], [9, 4800]]);
  assert.equal(panEmptiedSince(describeScale(pan(9, 4800), state), second.emptiedCount), false);
  line = scaleLineAfterWeight({ existing: line.quantity, base: line.base, kg: 9, newCrate: false });
  assert.deepEqual(line, { quantity: 16, base: 7, added: 9 });
  assert.equal(panEmptiedSince(second, null), false, "nothing taken yet: no crate to add to");
});

test("one pan topped up is still replaced, and F8 always adds", () => {
  assert.equal(scaleLineAfterWeight({ existing: 7, base: 0, kg: 9 }).quantity, 9, "same pan, more fruit: the pan is the whole amount");
  assert.deepEqual(scaleLineAfterWeight({ existing: 15, base: 7, kg: 8, add: true }), { quantity: 23, base: 15, added: 8 });
  assert.equal(scaleLineAfterWeight({ existing: 5, base: 7, kg: 2 }).quantity, 2, "a base bigger than the typed line is dropped");
  assert.equal(scaleLineAfterWeight({ existing: 0, base: 0, kg: 8, newCrate: true }).quantity, 8, "a new line just takes the weight");
  assert.equal(scaleLineAfterWeight({ existing: 0.1, base: 0, kg: 0.2, add: true }).quantity, 0.3);
});

test("a port the reader moved to is remembered, a port it is only trying is not", () => {
  // 22 Dec 2026: the scale kept "disconnecting". A Bluetooth SPP device gets a new outgoing COM
  // port after a re-pair, and the saved one then never opens again; the reader now sweeps the
  // other ports and moves. The move must outlive the app or every restart returns to the dead one.
  assert.equal(portToRemember({ status: "reading", port_name: "COM14" }, "COM12"), "COM14");
  assert.equal(portToRemember({ status: "reading", port_name: "COM12" }, "COM12"), null, "nothing moved");
  assert.equal(portToRemember({ status: "connecting", port_name: "COM14" }, "COM12"), null, "not answering yet");
  assert.equal(portToRemember({ status: "failed", port_name: "COM14" }, "COM12"), null);
  assert.equal(portToRemember({ status: "reading", port_name: "" }, "COM12"), null);
  assert.equal(portToRemember(null, "COM12"), null);
  assert.equal(portToRemember({ status: "reading", port_name: "COM14" }, ""), "COM14", "nothing saved yet");
});

test("the reader itself is what sweeps for a moved port, and the app saves where it landed", () => {
  const rust = readFileSync(new URL("../../../src-tauri/src/weighing_scale.rs", import.meta.url), "utf8");
  assert.match(rust, /SWEEP_AFTER_FAILURES/);
  assert.match(rust, /fn find_speaking_port\(/);
  assert.match(rust, /fn sounds_like_a_scale\(/);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /portToRemember\(status, readSavedScalePort\(scaleStorage\(\)\)\)/);
});
