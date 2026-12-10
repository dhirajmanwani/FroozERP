import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MISSING_VALUE,
  filterProductMasterList,
  finiteOrNull,
  formatOptionalCount,
  formatOptionalMoney,
  formatOptionalQuantity,
  isLowStock,
  lotListEmptyMessage,
  lotPanelMatchesEdit,
  pickQuantity,
  pickRate,
  matchesProductCode,
  productCode,
  codeListPages,
  productCodeListText,
  productCountSummary,
  productInCategory,
  productListEmptyMessage,
  unitDisplayName,
} from "./productMaster.js";

const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });

test("a missing number is missing, and a real zero is still zero", () => {
  for (const missing of [null, undefined, "", "   ", "abc", NaN, Infinity, true, false]) {
    assert.equal(finiteOrNull(missing), null, `${String(missing)} is not a number the row holds`);
  }
  assert.equal(finiteOrNull(0), 0);
  assert.equal(finiteOrNull("0"), 0);
  assert.equal(finiteOrNull("12.5"), 12.5);
  assert.equal(finiteOrNull(-3), -3);
});

test("money shows as the INR figure, or as a dash when the row does not carry it -- never ₹0.00 or ₹NaN", () => {
  assert.equal(formatOptionalMoney(null, currency), MISSING_VALUE);
  assert.equal(formatOptionalMoney(undefined, currency), MISSING_VALUE);
  assert.equal(formatOptionalMoney("", currency), MISSING_VALUE);
  assert.equal(formatOptionalMoney("not a rate", currency), MISSING_VALUE);
  assert.equal(formatOptionalMoney(0, currency), currency.format(0));
  assert.equal(formatOptionalMoney("80", currency), currency.format(80));
  assert.equal(formatOptionalMoney(80.456, currency), currency.format(80.456));
  assert.match(formatOptionalMoney(80.456, currency), /80\.46/);
});

test("quantities carry three decimals; counts are whole; both dash when missing", () => {
  assert.equal(formatOptionalQuantity(null), MISSING_VALUE);
  assert.equal(formatOptionalQuantity(""), MISSING_VALUE);
  assert.equal(formatOptionalQuantity(0), "0.000");
  assert.equal(formatOptionalQuantity("12.5"), "12.500");
  assert.equal(formatOptionalQuantity(1234.5678), "1,234.568");
  assert.equal(formatOptionalCount(undefined), MISSING_VALUE);
  assert.equal(formatOptionalCount(0), "0");
  assert.equal(formatOptionalCount("7"), "7");
});

test("rates keep the screen's old choice for positive values and only differ where the old one invented a zero", () => {
  // purchase_rate || effective_cost_per_unit
  assert.equal(pickRate(40, 42), 40);
  assert.equal(pickRate(0, 42), 42, "a zero first field still falls through, as `||` did");
  assert.equal(pickRate("", "42"), 42);
  assert.equal(pickRate(0, null), 0, "a real zero with nothing better is shown as zero");
  assert.equal(pickRate(null, undefined), null, "nothing at all is missing, not zero");
  assert.equal(pickRate("abc"), null);
});

test("quantities pick the first field that really holds a number, zero included", () => {
  // balance_qty ?? remaining_qty
  assert.equal(pickQuantity(0, 5), 0, "a sold-out lot is 0, not the other field");
  assert.equal(pickQuantity(null, 5), 5);
  assert.equal(pickQuantity("", 5), 5);
  assert.equal(pickQuantity(null, undefined), null);
});

test("units read as words on screen and keep their stored value", () => {
  assert.equal(unitDisplayName("KG"), "Kg");
  assert.equal(unitDisplayName("box"), "Box");
  assert.equal(unitDisplayName("PIECE"), "Piece");
  assert.equal(unitDisplayName("DOZEN"), "Dozen");
  assert.equal(unitDisplayName("CRATE"), "CRATE");
  // Other spellings of the same units read the same way.
  assert.equal(unitDisplayName("PCS"), "Piece");
  assert.equal(unitDisplayName("kgs"), "Kg");
  assert.equal(unitDisplayName(""), MISSING_VALUE);
  assert.equal(unitDisplayName(null), MISSING_VALUE);
});

test("low stock needs both numbers: unknown stock is not called low", () => {
  assert.equal(isLowStock({ current_stock: 2, minimum_stock: 5 }), true);
  assert.equal(isLowStock({ current_stock: 5, minimum_stock: 5 }), true, "at the level counts, as the stock reports do");
  assert.equal(isLowStock({ current_stock: 0, minimum_stock: 0 }), true);
  assert.equal(isLowStock({ current_stock: 6, minimum_stock: 5 }), false);
  assert.equal(isLowStock({ current_stock: null, minimum_stock: 5 }), false);
  assert.equal(isLowStock({ current_stock: 1, minimum_stock: null }), false);
  assert.equal(isLowStock({}), false);
});

const mango = { id: 1, product_name: "Kesar", category_id: 10, category_name: "Mango", active: true, barcode: "8901", unit: "KG", selling_rate: 120 };
const apple = { id: "product-2", product_name: "Shimla", category_id: "cat-apple", category_name: "Apple", active: true, unit: "BOX" };
const legacy = { id: 3, product_name: "Alphonso", category: "Mango", active: false, unit: "DOZEN" };
const orphan = { id: "004", product_name: "Loose", active: true, unit: "PIECE" };
const products = [mango, apple, legacy, orphan];

test("status filter: Active by default, Inactive, All", () => {
  assert.deepEqual(filterProductMasterList(products).map((p) => p.id), [1, "product-2", "004"]);
  assert.deepEqual(filterProductMasterList(products, { status: "inactive" }).map((p) => p.id), [3]);
  assert.equal(filterProductMasterList(products, { status: "all" }).length, 4);
});

test("category filter compares ids as opaque strings and falls back to the name", () => {
  const mangoCategory = { id: "10", category_name: "Mango" };
  assert.equal(productInCategory(mango, mangoCategory), true, "10 and \"10\" are the same id string");
  assert.equal(productInCategory(legacy, mangoCategory), true, "a legacy row with only the name");
  assert.equal(productInCategory(apple, mangoCategory), false);
  assert.equal(productInCategory({ id: 9, category_id: "010", category_name: "" }, mangoCategory), false, "\"010\" is not 10");
  assert.equal(productInCategory(orphan, null), true, "no category chosen shows everything");
  assert.deepEqual(filterProductMasterList(products, { status: "all", category: mangoCategory }).map((p) => p.id), [1, 3]);
});

test("search finds what it found before, plus the unit's display word", () => {
  assert.deepEqual(filterProductMasterList(products, { search: "8901" }).map((p) => p.id), [1]);
  assert.deepEqual(filterProductMasterList(products, { search: "apple" }).map((p) => p.id), ["product-2"]);
  assert.deepEqual(filterProductMasterList(products, { search: "dozen", status: "all" }).map((p) => p.id), [3]);
  assert.deepEqual(filterProductMasterList(products, { search: "  KESAR " }).map((p) => p.id), [1]);
  assert.deepEqual(filterProductMasterList(null), []);
});

test("the empty products table says why it is empty", () => {
  assert.equal(productListEmptyMessage({ totalCount: 0, search: "" }), "No products yet. Add your first product.");
  assert.equal(productListEmptyMessage({ totalCount: 4, search: " kiwi " }), "No products match \"kiwi\".");
  assert.equal(productListEmptyMessage({ totalCount: 0, search: "kiwi" }), "No products match \"kiwi\".");
  assert.equal(productListEmptyMessage({ totalCount: 4, search: "", filtered: true }), "No products match the chosen category and status.");
});

test("the empty lots table says why it is empty", () => {
  assert.equal(lotListEmptyMessage({ totalCount: 0 }), "This product has no stock lots yet.");
  assert.equal(lotListEmptyMessage({ totalCount: 3, search: "A1" }), "No lots match \"A1\".");
  assert.match(lotListEmptyMessage({ totalCount: 3, showSoldOut: false }), /Show sold-out lots/);
});

test("the Products tile counts from the same active rule as the table's default filter", () => {
  const summary = productCountSummary(products);
  assert.deepEqual(summary, { active: 3, total: 4, note: "3 active of 4" });
  assert.equal(summary.active, filterProductMasterList(products).length);
  assert.deepEqual(productCountSummary(undefined), { active: 0, total: 0, note: "0 active of 0" });
});

test("a new lot is offered only on the lots card of the product being edited, if any", () => {
  const deviceMango = { id: "product-1", product_name: "Kesar" };
  const cloudMango = { id: 1, global_id: "product-1", product_name: "Kesar" };
  assert.equal(lotPanelMatchesEdit({ lotPanelProduct: null }), false);
  assert.equal(lotPanelMatchesEdit({ lotPanelProduct: apple }), true, "nothing being edited: the card's own product");
  assert.equal(lotPanelMatchesEdit({ editingProductId: 1, editingProductKeys: ["1", "product-1"], lotPanelProduct: deviceMango }), true);
  assert.equal(lotPanelMatchesEdit({ editingProductId: 1, editingProductKeys: [], lotPanelProduct: cloudMango }), true);
  assert.equal(lotPanelMatchesEdit({ editingProductId: 1, editingProductKeys: ["1", "product-1"], lotPanelProduct: apple }), false,
    "editing Kesar with Shimla's lots open: the lot would be written to Kesar");
  assert.equal(lotPanelMatchesEdit({ editingProductId: "004", editingProductKeys: [], lotPanelProduct: { id: 4 } }), false, "\"004\" is not 4");
});

test("Product Master renders missing values as a dash and says why its tables are empty", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf('{activeView === "products" && (');
  const end = app.indexOf('{activeView === "purchase" && (');
  assert.ok(start > 0 && end > start, "the Product Master view is where it was");
  const view = app.slice(start, end);

  assert.match(app, /from "\.\/local\/productMaster"/);
  assert.match(view, /productListEmptyMessage\(\{ totalCount: products\.length, search: productListSearch/);
  assert.match(view, /lotListEmptyMessage\(\{ totalCount: productLots\.length/);
  assert.doesNotMatch(view, /No matching items found/);

  // The zero and NaN fallbacks the audit found must not come back.
  assert.doesNotMatch(view, /minimum_stock \|\| 0/);
  assert.doesNotMatch(view, /current_stock \|\| 0/);
  assert.doesNotMatch(view, /lot_count \|\| 0/);
  assert.doesNotMatch(view, /item_count \|\| 0/);
  assert.doesNotMatch(view, /currency\.format\(Number\(/);
  assert.match(view, /formatOptionalMoney\(product\.selling_rate, currency\)/);
  assert.match(view, /formatOptionalQuantity\(product\.current_stock\)/);
  assert.match(view, /formatOptionalCount\(category\.item_count\)/);

  // One vocabulary: products, never items; no 34px icon square holding text.
  assert.doesNotMatch(view, />[^<{]*\bItems?\b[^<]*</);
  assert.doesNotMatch(view, /className="remove-button"/);
  assert.doesNotMatch(view, /className="cart-empty"/);
  assert.match(view, /className="pm-notice"/);

  // The form keeps its id and the lots card is its own card after it.
  assert.ok(view.indexOf('<ModuleCard id="product-item-form"') < view.indexOf('<ModuleCard id="product-lots-card"'));
});

test("the new danger text button and the item table have styles; .remove-button is untouched", () => {
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  assert.match(css, /\n\.danger-text-button \{/);
  assert.match(css, /\n\.product-entry-item-table table \{/);
  assert.match(css, /\n\.remove-button \{\n  display: grid;\n  place-items: center;\n  width: 34px;\n  height: 34px;/);
});

test("every product already carries its own number, and the list shows it", () => {
  // The owner asked for a code to be generated for new products and for the ones he already has.
  // Nothing is generated: a product can only be created while the cloud is reachable, the cloud
  // stamps it with a number that never changes, and the device keeps that number as the id. The
  // whole job was showing it.
  assert.equal(productCode({ id: "7", product_name: "Imported apple" }), "7");
  assert.equal(productCode({ id: 23 }), "23");
  assert.equal(productCode({ id: "  41  " }), "41", "trimmed, and nothing more");
  assert.equal(productCode({}), "", "a product with no id has no code to show");
  assert.equal(productCode(null), "");
  // CLAUDE.md: `"004"` and `4` are different entities. A code must never tidy one into the other.
  assert.equal(productCode({ id: "004" }), "004");
});

test("searching a code finds that product and not its neighbours", () => {
  const products = [
    { id: "7", product_name: "Imported apple", active: true },
    { id: "17", product_name: "Shine Muscat Grapes", active: true },
    { id: "70", product_name: "MATIRA", active: true },
  ];
  const found = filterProductMasterList(products, { search: "7", status: "all" });
  assert.deepEqual(found.map((product) => product.id), ["7"], "7 means product 7, not 17 and 70");

  const stillByName = filterProductMasterList(products, { search: "matira", status: "all" });
  assert.deepEqual(stillByName.map((product) => product.id), ["70"], "searching by name still works");

  const byPartOfName = filterProductMasterList(products, { search: "grapes", status: "all" });
  assert.deepEqual(byPartOfName.map((product) => product.id), ["17"]);
});

test("the Products table shows the code column", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /key="code">Code<\/span>/, "the column header");
  assert.match(app, /productCode\(product\) \|\| MISSING_VALUE/, "and the cell, which says — rather than blank, when there is none");
});

test("the code list copies as text a shopkeeper can read and paste", () => {
  const text = productCodeListText([
    { id: "23", product_name: "MATIRA", unit: "KG" },
    { id: "7", product_name: "Imported apple", unit: "KG" },
    { id: "4", product_name: "Mix Fruit Juice Can", unit: "PIECE" },
  ]);
  const lines = text.split("\n");
  assert.equal(lines[0], "Product codes (3)");
  assert.equal(lines[1], "");
  // Ordered by code, because a list you read to look something up is ordered by what you look up.
  assert.deepEqual(lines.slice(2), [
    " 4  Mix Fruit Juice Can (Piece)",
    " 7  Imported apple (Kg)",
    "23  MATIRA (Kg)",
  ]);
  // Padded so the names line up when pasted into a monospaced box.
  assert.ok(lines[2].startsWith(" 4"), "a shorter code is padded to the longest");
});

test("the code list copies what is on screen, and nothing when there is nothing", () => {
  assert.equal(productCodeListText([]), "", "an empty list copies nothing rather than a bare heading");
  assert.equal(productCodeListText(), "");
  assert.equal(productCodeListText(null), "");
  const oneOnly = productCodeListText([{ id: "7", product_name: "Imported apple", unit: "KG" }]);
  assert.match(oneOnly, /^Product codes \(1\)/, "the count is of what was handed in, not of the shop");
});

test("a product with no code or no name is listed, not dropped", () => {
  // A missing product is harder to notice than an odd-looking one.
  const text = productCodeListText([
    { id: "", product_name: "Nameless lot item", unit: "KG" },
    { id: "7", product_name: "   ", unit: "KG" },
  ]);
  const lines = text.split("\n").slice(2);
  assert.equal(lines.length, 2);
  assert.ok(lines.some((line) => line.includes("Unnamed product")));
  assert.ok(lines[lines.length - 1].trim().startsWith("-"), "a product with no code sorts last under a dash");
});

test("the Products screen offers the list and copies only what is filtered", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /Copy code list/, "the button");
  assert.match(app, /productCodeListText\(filteredProducts/, "it copies the filtered list, not every product");
  assert.match(app, /clipboard refused the text/, "a copy that did nothing must say so");
});

test("the code list is split into pages without losing a line", () => {
  const text = ["Product codes (5)", "", "1  A", "2  B", "3  C", "4  D", "5  E"].join("\n");
  const pages = codeListPages(text, 3);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages[0], ["Product codes (5)", "", "1  A"]);
  assert.deepEqual(pages[2], ["5  E"]);
  // Every line that went in comes out, in order: a list that quietly drops its last four products
  // is worse than one that needs a second sheet.
  assert.deepEqual(pages.flat(), text.split("\n"));
});

test("page splitting survives silly inputs rather than looping or crashing", () => {
  assert.deepEqual(codeListPages(""), []);
  assert.deepEqual(codeListPages(), []);
  assert.deepEqual(codeListPages(null), []);
  assert.equal(codeListPages("a\nb\nc", 0).length, 3, "a page of no lines is treated as one line");
  assert.equal(codeListPages("a\nb\nc", -5).length, 3);
  assert.equal(codeListPages("a\nb\nc", 99).length, 1);
});

test("the Products screen can print the list as well as copy it", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /Print codes/, "the button");
  assert.match(app, /codeListPages\(text,/, "it paginates rather than writing off the page");
  assert.match(app, /stage_pdf_for_printing/, "one call writes the file and opens it; see silentPrinting.test.mjs");
  assert.match(app, /doc\.setFont\("courier"/, "monospaced, because the codes are padded to line up");
  assert.match(app, /Copy code list still works/, "a failure names the other way out");
});

test("a code answers whole, never as a substring", () => {
  assert.equal(matchesProductCode({ id: 7 }, "7"), true);
  assert.equal(matchesProductCode({ id: 17 }, "7"), false, "17 is not product 7");
  assert.equal(matchesProductCode({ id: 70 }, "7"), false);
  assert.equal(matchesProductCode({ id: 7 }, "  7  "), true, "what a person types is trimmed");
  // CLAUDE.md: ids are opaque strings. "004" and 4 are different products, so a code must not be
  // tidied into a number on its way to being compared.
  assert.equal(matchesProductCode({ id: "004" }, "004"), true);
  assert.equal(matchesProductCode({ id: "004" }, "4"), false);
  assert.equal(matchesProductCode({ id: 4 }, "004"), false);
  // Nothing typed is not a match for everything: this one is an extra arm on a search, and a blank
  // query that said "yes" would put every product at the top of the list.
  assert.equal(matchesProductCode({ id: 7 }, ""), false);
  assert.equal(matchesProductCode({ id: 7 }, "   "), false);
  assert.equal(matchesProductCode({ id: 7 }, null), false);
  assert.equal(matchesProductCode({}, "7"), false);
  assert.equal(matchesProductCode(null, "7"), false);
});

test("App.jsx: POS searches the code too, and an exact code leads the list", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const pos = app.slice(app.indexOf("const posMatches = useMemo("), app.indexOf("const posSearching ="));
  // The whole point of the fix: the owner typed a code at the counter and nothing came up, because
  // POS looked at the name, category, barcode, unit, rate and lots -- and never at the code.
  assert.match(pos, /if \(matchesProductCode\(product, query\)\) return true;/, "POS must look at the code");
  assert.match(
    pos,
    /Number\(matchesProductCode\(right, query\)\) - Number\(matchesProductCode\(left, query\)\)/,
    "an exact code is an exact answer and must not sit below rate substring matches",
  );
  // One definition, shared with the Products list, so the two screens cannot disagree about what a
  // code matches.
  assert.match(app, /matchesProductCode[^\n]*from "\.\/local\/productMaster"/);
  assert.doesNotMatch(pos, /productCode\(product\)[^\n]*===/, "the rule lives in the module, not inlined here");
});
