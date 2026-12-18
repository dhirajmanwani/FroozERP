import test from "node:test";
import assert from "node:assert/strict";

/**
 * `scripts/cloud/compare-pushed-sale-totals.mjs` compares what a counter pushed with what the cloud
 * saved. Its first real run (18 Dec 2026) named one bill 17.76 apart and reported it as a
 * shortfall in the books -- and the cause was an EDIT, so the figure it printed was wrong. These
 * hold the part that decides: a bill changed after it was pushed is MEANT to differ, and must never
 * be counted as a disagreement.
 */

const load = () => import("../../../scripts/cloud/compare-pushed-sale-totals.mjs");

const bill = (overrides = {}) => ({
  id: 1,
  invoice_no: "INV-1",
  bill_no: "181226-001",
  sale_date: "2026-12-18",
  sale_status: "COMPLETED",
  edited_at: null,
  edit_reason: null,
  cancelled_at: null,
  cloud_total: 300,
  cloud_gross: 300,
  cloud_item_discount: 0,
  cloud_bill_discount: 0,
  cloud_tax: 0,
  cloud_charges: 0,
  device_total: 300,
  device_gross: 300,
  device_item_discount: 0,
  device_bill_discount: 0,
  device_tax: 0,
  device_charges: 0,
  ...overrides,
});

test("a bill edited after it was pushed is not a disagreement and is not in the total", async () => {
  const { classifyPushedBills } = await load();
  // 181226-014 as it really was: pushed at 317.76, now 300.00 after a 17.76 bill discount.
  const edited = bill({
    bill_no: "181226-014",
    sale_status: "EDITED",
    edited_at: "2026-12-18T16:40:00.000Z",
    edit_reason: "Discount given",
    device_total: 317.76,
    device_gross: 317.76,
    cloud_total: 300,
    cloud_gross: 317.76,
    cloud_bill_discount: 17.76,
  });
  const result = classifyPushedBills([bill(), edited]);
  assert.equal(result.compared, 2);
  assert.equal(result.agree, 1);
  assert.equal(result.changedSince.length, 1);
  assert.equal(result.changedSince[0].bill_no, "181226-014");
  assert.equal(result.apart.length, 0, "an edit is not a pricing disagreement");
  assert.equal(result.total, 0, "and it must not be reported as money missing from the books");
});

test("a cancelled bill is counted the same way, by its cancelled_at alone", async () => {
  const { classifyPushedBills, changedAfterPush } = await load();
  const cancelled = bill({ cancelled_at: "2026-12-18T17:00:00.000Z", cloud_total: 0, device_total: 300 });
  assert.equal(changedAfterPush(cancelled), true);
  // A status of CANCELLED with no timestamp, and a timestamp with no status, both count.
  assert.equal(changedAfterPush(bill({ sale_status: "CANCELLED" })), true);
  assert.equal(changedAfterPush(bill({ edited_at: "2026-12-18T16:00:00.000Z" })), true);
  assert.equal(changedAfterPush(bill()), false);
  const result = classifyPushedBills([cancelled]);
  assert.equal(result.apart.length, 0);
  assert.equal(result.total, 0);
});

test("a bill nobody touched whose figures differ is the real finding, and is totalled", async () => {
  const { classifyPushedBills } = await load();
  const apart = bill({
    bill_no: "181226-020",
    device_total: 450.75,
    device_tax: 0,
    cloud_total: 468.51,
    cloud_tax: 17.76,
  });
  const result = classifyPushedBills([apart]);
  assert.equal(result.changedSince.length, 0);
  assert.equal(result.apart.length, 1);
  assert.equal(result.total, 17.76);
});

test("a paisa of rounding on either side is not a difference", async () => {
  const { classifyPushedBills } = await load();
  const result = classifyPushedBills([bill({ device_total: 300.0, cloud_total: 300.004 })]);
  assert.equal(result.agree, 1);
  assert.equal(result.apart.length, 0);
});

test("what moved names only the parts that moved, with their direction", async () => {
  const { whatMoved } = await load();
  assert.deepEqual(
    whatMoved(bill({ device_bill_discount: 0, cloud_bill_discount: 17.76, device_total: 317.76, cloud_total: 300 })),
    ["bill discount +17.76"],
  );
  assert.deepEqual(whatMoved(bill({ device_charges: 20, cloud_charges: 0 })), ["charges -20.00"]);
  assert.deepEqual(whatMoved(bill()), []);
});

test("the report says what it found and never calls an edit a shortfall", async () => {
  const { printComparison } = await load();
  const lines = [];
  printComparison(
    [bill({ bill_no: "181226-014", sale_status: "EDITED", edited_at: "2026-12-18T16:40:00.000Z", edit_reason: "Discount given", device_total: 317.76, cloud_total: 300 })],
    (line) => lines.push(line),
  );
  const text = lines.join("\n");
  assert.match(text, /Edited or cancelled later: 1/);
  assert.match(text, /Genuinely priced apart   : 0/);
  assert.match(text, /the difference IS the change/);
  assert.match(text, /181226-014/);
  assert.match(text, /Discount given/);
  assert.doesNotMatch(text, /the books hold/, "nothing is missing from the books here");
});

// Importing the command must open no database and print nothing -- the rule PR #135/#136 set for
// `inspect-local-db.mjs`, and the Windows trap that broke it.
test("the entry-point guard converts its own URL with fileURLToPath, never with .pathname", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../../../scripts/cloud/compare-pushed-sale-totals.mjs", import.meta.url), "utf8");
  const guard = source.slice(source.indexOf("if (process.argv[1]"));
  assert.match(guard, /fileURLToPath\(import\.meta\.url\)/);
  assert.doesNotMatch(
    guard,
    /new URL\(import\.meta\.url\)\.pathname/,
    "on Windows that pathname is /F:/... and resolves to \\F:\\..., so the guard is never true and the command prints nothing",
  );
  assert.match(source, /import \{ fileURLToPath \} from "node:url";/);
});

test("importing the command prints nothing and needs no database", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("../../../scripts/cloud/compare-pushed-sale-totals.mjs", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(script)});`],
    { encoding: "utf8", env: { ...process.env, DATABASE_URL: "", DATABASE_PUBLIC_URL: "" } },
  );
  assert.equal(output.trim(), "", "importing it must not print a report or ask for a connection");
});
