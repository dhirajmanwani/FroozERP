import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { lineManualDiscount } from "./discounts.js";
import {
  bestLineAutoPrice,
  buildProductSlabPayload,
  describeLineProductSlab,
  describeProductSlab,
  findProductSlabOverlap,
  groupProductSlabs,
  matchProductSlab,
  productSlabClaim,
  productSlabDraftFrom,
  productSlabMatches,
  reconcileCartProductSlabs,
  repriceLineQuantity,
  validateProductSlabDraft,
} from "./productSlabs.js";

const apple5 = { id: 11, product_id: 7, min_qty: "5.000", max_qty: null, discount_type: "PERCENTAGE", discount_value: "10.00", active: true };
const apple2 = { id: 12, product_id: 7, min_qty: "2", max_qty: "4.999", discount_type: "PER_UNIT_AMOUNT", discount_value: "5", active: true };
const slabs = [apple5, apple2];

test("a slab fits its own product, inside its range, ends included; switched off never", () => {
  assert.equal(productSlabMatches(apple5, "7", 5), true);
  assert.equal(productSlabMatches(apple5, 7, 4.999), false);
  assert.equal(productSlabMatches(apple2, 7, 4.999), true);
  assert.equal(productSlabMatches(apple2, 7, 5), false);
  assert.equal(productSlabMatches(apple5, "007", 9), false, "ids are text: 007 is not 7");
  assert.equal(productSlabMatches({ ...apple5, active: false }, 7, 9), false);
  assert.equal(productSlabMatches(apple5, 7, 0), false);
});

test("the slab taking most off the line wins; a tie goes to the newest", () => {
  assert.deepEqual(matchProductSlab(slabs, { productId: 7, quantity: 6, rate: 100 }), { slab: apple5, perUnit: 10, amount: 60 });
  assert.equal(matchProductSlab(slabs, { productId: 7, quantity: 3, rate: 100 }).amount, 15);
  assert.equal(matchProductSlab(slabs, { productId: 7, quantity: 1, rate: 100 }).slab, null);
  const twin = { ...apple5, id: 13, discount_type: "PER_UNIT_AMOUNT", discount_value: 10, min_qty: 6 };
  assert.equal(matchProductSlab([apple5, twin], { productId: 7, quantity: 6, rate: 100 }).slab.id, 13);
});

test("lot discount or product slab: the bigger one is given, never both", () => {
  const lot = { id: 3, discount_type: "FIXED_AMOUNT", discount_value: 8 };
  const slabWins = bestLineAutoPrice({ baseRate: 100, quantity: 6, lotDiscount: lot, productSlabs: slabs, productId: 7 });
  assert.equal(slabWins.discount_amount, 60);
  assert.equal(slabWins.lot_discount_id, null);
  assert.equal(slabWins.product_slab_id, 11);
  assert.equal(slabWins.selling_rate, 100);
  const lotWins = bestLineAutoPrice({ baseRate: 100, quantity: 3, lotDiscount: lot, productSlabs: slabs, productId: 7 });
  assert.equal(lotWins.discount_amount, 24);
  assert.equal(lotWins.lot_discount_id, 3);
  assert.equal(lotWins.product_slab_id, null);
  const special = { id: 4, discount_type: "SPECIAL_RATE", discount_value: 85 };
  const specialWins = bestLineAutoPrice({ baseRate: 100, quantity: 6, lotDiscount: special, productSlabs: slabs, productId: 7 });
  assert.equal(specialWins.selling_rate, 85, "₹15 a kg off beats 10%");
  assert.equal(specialWins.discount_amount, 0);
});

const line = (extra = {}) => ({
  line_id: "a", product_id: 7, product_name: "Apple", unit: "KG", inventory_batch_id: "L1",
  default_selling_rate: 100, selling_rate: 100, quantity: "1", discount_amount: 0,
  lot_discount_id: null, lot_discount_type: null, lot_discount_value: 0, ...extra,
});

test("a quantity change re-prices the line and keeps the cashier's own discount on top", () => {
  const six = repriceLineQuantity(line({ discount_amount: 3 }), "6", { productSlabs: slabs });
  assert.equal(six.product_slab_id, 11);
  assert.equal(six.discount_amount, 63);
  assert.equal(six.quantity, "6");
  const back = repriceLineQuantity(six, "1", { productSlabs: slabs });
  assert.equal(back.product_slab_id, null);
  assert.equal(back.discount_amount, 3);
});

test("lines POS does not price are left alone: a typed rate, a combo's, an order's", () => {
  assert.equal(repriceLineQuantity(line({ selling_rate: 90 }), "6", { productSlabs: slabs }), null);
  assert.equal(repriceLineQuantity(line({ keep_price: true }), "6", { productSlabs: slabs }), null);
  assert.equal(repriceLineQuantity(line({ combo_id: 4, combo_line_key: "c1", combo_type: "FIXED" }), "6", { productSlabs: slabs }), null);
});

test("new or changed slabs re-price the cart and name the lines", () => {
  const cart = [line({ quantity: "6" }), line({ line_id: "b", product_id: 9, product_name: "Kiwi" })];
  const { cart: next, changed } = reconcileCartProductSlabs(cart, { productSlabs: slabs });
  assert.deepEqual(changed, ["Apple"]);
  assert.equal(next[0].discount_amount, 60);
  assert.equal(next[1], cart[1]);
  assert.equal(reconcileCartProductSlabs(next, { productSlabs: slabs }).changed.length, 0);
});

test("the slab's part is POS's own, not the cashier's 5%", () => {
  const priced = repriceLineQuantity(line(), "6", { productSlabs: slabs });
  const check = lineManualDiscount(priced);
  assert.equal(check.manualPart, 0);
  assert.equal(check.needsApproval, false);
  assert.equal(check.base, 540);
  assert.deepEqual(productSlabClaim(priced), { product_slab_id: 11, product_slab_type: "PERCENTAGE", product_slab_value: 10 });
  assert.deepEqual(productSlabClaim(line()), { product_slab_id: null, product_slab_type: null, product_slab_value: 0 });
});

test("the words on the screen and the bill", () => {
  assert.equal(describeProductSlab(apple5, "KG"), "5 kg or more → 10% off");
  assert.equal(describeProductSlab(apple2, "KG"), "2 to 4.999 kg → ₹5 off per kg");
  assert.equal(describeProductSlab({ min_qty: 12, discount_type: "PER_UNIT_AMOUNT", discount_value: 2 }, "PIECE"), "12 pieces or more → ₹2 off per piece");
  assert.equal(describeLineProductSlab(repriceLineQuantity(line(), "6", { productSlabs: slabs })), "5 kg+ offer: 10% off");
  assert.equal(describeLineProductSlab(line()), "");
});

test("the form refuses what POS could not give", () => {
  assert.deepEqual(validateProductSlabDraft({ min_qty: "5", discount_type: "PERCENTAGE", discount_value: "10" }, { unit: "KG" }), {});
  assert.match(validateProductSlabDraft({ min_qty: "", discount_type: "PERCENTAGE", discount_value: "10" }).min_qty, /starts at/);
  assert.match(validateProductSlabDraft({ min_qty: "2.5", discount_type: "PERCENTAGE", discount_value: "10" }, { unit: "PIECE" }).min_qty, /whole/);
  assert.match(validateProductSlabDraft({ min_qty: "5", max_qty: "5", discount_type: "PERCENTAGE", discount_value: "10" }, { unit: "KG" }).max_qty, /more than the starting/);
  assert.match(validateProductSlabDraft({ min_qty: "5", discount_type: "PERCENTAGE", discount_value: "120" }).discount_value, /100%/);
  assert.match(validateProductSlabDraft({ min_qty: "5", discount_type: "PER_UNIT_AMOUNT", discount_value: "100" }, { unit: "KG", rate: 100 }).discount_value, /give it away/);
  assert.match(validateProductSlabDraft({ min_qty: "5", discount_type: "PERCENTAGE", discount_value: "" }).discount_value, /Type the discount/);
});

test("two active slabs of one product may not share a quantity", () => {
  assert.equal(findProductSlabOverlap({ product_id: 7, min_qty: "4", max_qty: "4.5" }, slabs)?.id, 12);
  assert.equal(findProductSlabOverlap({ product_id: 7, min_qty: "1", max_qty: "1.999" }, slabs), null);
  assert.equal(findProductSlabOverlap({ product_id: 8, min_qty: "1" }, slabs), null);
  assert.equal(findProductSlabOverlap({ product_id: 7, min_qty: "6" }, slabs, { ignoreId: 11 }), null);
  assert.equal(findProductSlabOverlap({ product_id: 7, min_qty: "6", active: false }, slabs), null);
});

test("payload, back to the form, and grouped by product", () => {
  assert.deepEqual(buildProductSlabPayload({ product_id: "7", min_qty: "5", max_qty: "", discount_type: "percentage", discount_value: "10" }),
    { product_id: "7", min_qty: 5, max_qty: null, discount_type: "PERCENTAGE", discount_value: 10, active: true });
  assert.deepEqual(productSlabDraftFrom(apple5), { min_qty: "5", max_qty: "", discount_type: "PERCENTAGE", discount_value: "10", active: true });
  const groups = groupProductSlabs([{ ...apple5, product_name: "Apple" }, { ...apple2, product_name: "Apple" }, { id: 20, product_id: 2, product_name: "Banana", min_qty: 3 }]);
  assert.deepEqual(groups.map((group) => group.productName), ["Apple", "Banana"]);
  assert.deepEqual(groups[0].slabs.map((slab) => slab.id), [12, 11]);
});

test("App.jsx: POS prices lines through the slab helpers and sends the claim", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /const repriced = repriceLineQuantity\(item, value, \{ lotDiscount: lotDiscountFor\(item\.inventory_batch_id\), productSlabs \}\);/);
  assert.match(app, /reconcileCartProductSlabs\(lots\.cart, \{ lotDiscountFor, productSlabs \}\)/);
  assert.match(app, /bestLineAutoPrice\(\{ baseRate: defaultRate, quantity: nextQuantity, lotDiscount, productSlabs, productId: product\.id \}\)/);
  assert.equal((app.match(/\.\.\.productSlabClaim\(item\),/g) || []).length, 4, "desktop checkout, browser checkout and both bill-edit payloads");
  assert.match(app, /productSlabs=\{productDiscountSlabs\}/);
});

test("a counter's POS names the product by its global id, and the offer still fits (4 Dec 2026)", async () => {
  const { matchProductSlab, productSlabOnProduct } = await import("./productSlabs.js");
  const slab = { id: 12, product_id: 35, product_global_id: "product-35", min_qty: "10.000", max_qty: "20.000", discount_type: "PER_UNIT_AMOUNT", discount_value: "20.00", active: true };
  assert.equal(productSlabOnProduct(slab, "product-35"), true);
  assert.equal(productSlabOnProduct(slab, "35"), true);
  assert.equal(productSlabOnProduct(slab, "product-36"), false);
  const hit = matchProductSlab([slab], { productId: "product-35", quantity: 10, rate: 200 });
  assert.equal(hit.slab?.id, 12);
  assert.equal(hit.amount, 200);
  // A newer product's global id is a uuid, not the row id with a prefix.
  const uuidSlab = { ...slab, product_global_id: "product-8f1c2d" };
  assert.equal(matchProductSlab([uuidSlab], { productId: "product-8f1c2d", quantity: 10, rate: 200 }).amount, 200);
  assert.equal(matchProductSlab([uuidSlab], { productId: "product-35", quantity: 10, rate: 200 }).slab, null);
});

test("the server sends each offer's product global id, so a counter can match it", () => {
  const server = readFileSync(new URL("../../../backend/server.js", import.meta.url), "utf8");
  assert.equal((server.match(/SELECT s\.id, s\.product_id, p\.global_id AS product_global_id,/g) || []).length, 2);
});
