import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { asDesktopRefusal, desktopRefusalMessage } from "./desktopRefusal.js";

test("a bare string from the desktop becomes an error that still carries its own words", () => {
  const refusal = asDesktopRefusal("Selected lot does not have enough local stock for Apples", "pos_sale_edit_local");
  assert.ok(refusal instanceof Error);
  assert.equal(
    desktopRefusalMessage(refusal),
    "Selected lot does not have enough local stock for Apples.",
    "shown as a sentence, in the words the device used",
  );
});

test("an Error keeps its message, and a refusal with no words at all still names what failed", () => {
  const thrown = new Error("no such table: local_pos_invoice_items");
  assert.equal(desktopRefusalMessage(asDesktopRefusal(thrown, "pos_sale_edit_local")), "no such table: local_pos_invoice_items.");
  assert.match(desktopRefusalMessage(asDesktopRefusal("", "pos_sale_edit_local")), /pos_sale_edit_local/);
});

test("a sentence that already ends is not given a second full stop", () => {
  assert.equal(desktopRefusalMessage(asDesktopRefusal("Cancelled sale cannot be edited.")), "Cancelled sale cannot be edited.");
  assert.equal(desktopRefusalMessage(asDesktopRefusal("Is the bill open?")), "Is the bill open?");
});

test("a server answer is not this computer's refusal, so the caller's own handling stands", () => {
  assert.equal(desktopRefusalMessage({ response: { data: { message: "Invoice not found" } } }), "");
  assert.equal(desktopRefusalMessage(new Error("Network Error")), "");
  assert.equal(desktopRefusalMessage(undefined), "");
});

test("every local command is tagged on the way out, and the screens read it first", () => {
  const bridge = readFileSync(new URL("./localDatabase.js", import.meta.url), "utf8");
  assert.match(bridge, /throw asDesktopRefusal\(error, command\);/);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  for (const fallback of [
    "The bill was not updated. Nothing was changed; try again.",
    "The bill was not saved. Nothing was billed; try again.",
    "The bill was not cancelled. Nothing was changed; try again.",
  ]) {
    const line = app.split("\n").find((row) => row.includes(fallback));
    assert.ok(line, `${fallback} is still shown somewhere`);
    assert.match(line, /desktopRefusalMessage\(error\) \|\|/, `"${fallback}" must not hide what the device said`);
  }
});
