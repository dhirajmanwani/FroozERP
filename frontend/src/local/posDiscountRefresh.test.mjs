import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  POS_DISCOUNT_MIN_GAP_MS,
  POS_DISCOUNT_REFRESH_MS,
  keepDiscountListIfSame,
  shouldRefreshPosDiscounts,
} from "./posDiscountRefresh.js";

const base = { view: "sales", signedIn: true, localOnly: false, online: true, lastRefreshedAt: 0, now: 100_000 };

test("opening POS asks for the discounts at once", () => {
  assert.equal(shouldRefreshPosDiscounts(base), true);
});

test("an open POS asks again on its timer", () => {
  assert.equal(shouldRefreshPosDiscounts({ ...base, lastRefreshedAt: base.now - POS_DISCOUNT_REFRESH_MS }), true);
});

test("never twice within a few seconds", () => {
  assert.equal(shouldRefreshPosDiscounts({ ...base, lastRefreshedAt: base.now - 1000 }), false);
  assert.equal(shouldRefreshPosDiscounts({ ...base, lastRefreshedAt: base.now - POS_DISCOUNT_MIN_GAP_MS }), true);
});

test("Local Only, offline, signed out or another screen ask nothing", () => {
  assert.equal(shouldRefreshPosDiscounts({ ...base, localOnly: true }), false);
  assert.equal(shouldRefreshPosDiscounts({ ...base, online: false }), false);
  assert.equal(shouldRefreshPosDiscounts({ ...base, signedIn: false }), false);
  assert.equal(shouldRefreshPosDiscounts({ ...base, view: "discounts" }), false);
  assert.equal(shouldRefreshPosDiscounts(), false);
});

test("an unchanged list is kept as it was, so the cart is not re-priced for nothing", () => {
  const current = [{ id: 7, inventory_batch_id: 48, discount_value: "7.00", active: true }];
  const same = [{ id: 7, inventory_batch_id: 48, discount_value: "7.00", active: true }];
  assert.equal(keepDiscountListIfSame(current, same), current);
});

test("a changed list replaces the old one", () => {
  const current = [{ id: 7, active: true }];
  const stopped = [{ id: 7, active: false }];
  assert.equal(keepDiscountListIfSame(current, stopped), stopped);
  assert.deepEqual(keepDiscountListIfSame(current, []), []);
  assert.equal(keepDiscountListIfSame([], current), current);
});

test("an answer that is not a list keeps what POS has", () => {
  const current = [{ id: 1 }];
  assert.equal(keepDiscountListIfSame(current, null), current);
  assert.equal(keepDiscountListIfSame(current, { message: "error" }), current);
});

test("App asks while POS is open, and a sync from the reconnect path refreshes like the timer's", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /shouldRefreshPosDiscounts\(\{\n\s+view: activeViewRef\.current,/);
  assert.match(app, /window\.setInterval\(refreshPosDiscounts, POS_DISCOUNT_REFRESH_MS\)/);
  assert.match(app, /setLotDiscounts\(\(current\) => keepDiscountListIfSame\(current, lots\.value\.data\)\)/);
  assert.doesNotMatch(app, /if \(!status\.lastError\) await refreshBusinessDataAfterSync\(\);/);
});
