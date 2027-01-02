import test from "node:test";
import assert from "node:assert/strict";
import { filterBySearch, matchesSearch, searchRank, searchWords, SEARCH_RANK_NO_MATCH } from "./searchMatch.js";

const products = [
  { name: "Strawberry", rate: 300 },
  { name: "Strawberry Crush", rate: 120 },
  { name: "Blueberry", rate: 450 },
  { name: "45 Dana Desi Kinnow", rate: 90 },
  { name: "Kiwi 45 Pc", rate: 145 },
  { name: "Elaichi Kela", rate: 45 },
];
const fieldsOf = (product) => ({ primary: [product.name], secondary: [product.rate] });

test("strawberry answers with strawberry alone", () => {
  const found = filterBySearch(products, "strawberry", fieldsOf).map((product) => product.name);
  assert.deepEqual(found, ["Strawberry"]);
});

test("45 answers with both products called 45, not the fruit priced 45", () => {
  const found = filterBySearch(products, "45", fieldsOf).map((product) => product.name);
  assert.deepEqual(found, ["45 Dana Desi Kinnow", "Kiwi 45 Pc"]);
});

test("a rate match still answers when no name has the word", () => {
  const found = filterBySearch(products, "450", fieldsOf).map((product) => product.name);
  assert.deepEqual(found, ["Blueberry"]);
  const onlyRate = filterBySearch(products, "300", fieldsOf).map((product) => product.name);
  assert.deepEqual(onlyRate, ["Strawberry"]);
});

test("part of a word answers while nothing better is there", () => {
  assert.deepEqual(filterBySearch(products, "straw", fieldsOf).map((p) => p.name), ["Strawberry", "Strawberry Crush"]);
  assert.deepEqual(filterBySearch(products, "berry", fieldsOf).map((p) => p.name), ["Strawberry", "Strawberry Crush", "Blueberry"]);
});

test("every word typed has to be found", () => {
  assert.deepEqual(filterBySearch(products, "desi kinnow", fieldsOf).map((p) => p.name), ["45 Dana Desi Kinnow"]);
  assert.deepEqual(filterBySearch(products, "kiwi kela", fieldsOf), []);
});

test("the words may come in any order", () => {
  assert.deepEqual(filterBySearch(products, "kinnow desi", fieldsOf).map((p) => p.name), ["45 Dana Desi Kinnow"]);
});

test("an empty box keeps the whole list", () => {
  assert.equal(filterBySearch(products, "", fieldsOf).length, products.length);
  assert.equal(filterBySearch(products, "   ", fieldsOf).length, products.length);
});

test("nothing found is an empty list, not the whole list", () => {
  assert.deepEqual(filterBySearch(products, "mango", fieldsOf), []);
});

test("ranks, one by one", () => {
  const fields = { primary: ["Kiwi 45 Pc"], secondary: ["145", "2026-12-26"] };
  assert.equal(searchRank(fields, "kiwi 45 pc"), 0);
  assert.equal(searchRank(fields, "45"), 1);
  assert.equal(searchRank(fields, "kiw"), 2);
  assert.equal(searchRank(fields, "iwi"), 3);
  assert.equal(searchRank(fields, "2026-12-26"), 4);
  assert.equal(searchRank(fields, "mango"), SEARCH_RANK_NO_MATCH);
});

test("a row's rank is the worst of the words typed", () => {
  const fields = { primary: ["45 Dana Desi Kinnow"], secondary: [] };
  assert.equal(searchRank(fields, "45 kinn"), 2);
});

test("commas in numbers do not hide a match", () => {
  assert.equal(searchRank({ primary: ["Bill 1,150"] }, "1150"), 1);
  assert.deepEqual(searchWords("₹1,150.00 / Kg"), ["1150.00", "kg"]);
});

test("matchesSearch takes a plain list of values", () => {
  assert.equal(matchesSearch(["Elaichi Kela", "Fruit"], "kela"), true);
  assert.equal(matchesSearch(["Elaichi Kela", "Fruit"], "mango"), false);
  assert.equal(matchesSearch(["Elaichi Kela"], ""), true);
  assert.equal(matchesSearch({ primary: ["Kiwi"], secondary: [45] }, "45"), true);
});

test("a row with nothing in it never answers", () => {
  assert.equal(searchRank({ primary: [null, "", undefined], secondary: [] }, "kiwi"), SEARCH_RANK_NO_MATCH);
});

test("the Products list answers the owner's two examples", async () => {
  const { filterProductMasterList } = await import("./productMaster.js");
  const products = [
    { id: 1, product_name: "Strawberry", active: true, selling_rate: 300 },
    { id: 2, product_name: "Kiwi", active: true, selling_rate: 45 },
    { id: 3, product_name: "45 Dana Desi Kinnow", active: true, selling_rate: 90 },
    { id: 4, product_name: "Kiwi 45 Pc", active: true, selling_rate: 145 },
    { id: 5, product_name: "Strawberry Crush", active: true, selling_rate: 120 },
  ];
  assert.deepEqual(
    filterProductMasterList(products, { search: "strawberry" }).map((product) => product.id),
    [1],
  );
  assert.deepEqual(
    filterProductMasterList(products, { search: "45" }).map((product) => product.id),
    [3, 4],
  );
});

test("the order pick list answers the same way", async () => {
  const { searchOrderPickList } = await import("./orderStock.js");
  const items = [
    { productId: 1, name: "Strawberry", unit: "KG", available: 5 },
    { productId: 2, name: "Kiwi 45 Pc", unit: "PIECE", available: 9 },
    { productId: 3, name: "45 Dana Desi Kinnow", unit: "KG", available: 4 },
  ];
  assert.deepEqual(searchOrderPickList(items, "45").map((item) => item.productId), [3, 2]);
  assert.deepEqual(searchOrderPickList(items, "strawberry").map((item) => item.productId), [1]);
});

const kiwis = [
  { name: "Golden Kiwi", rate: 260 },
  { name: "Kiwi 45 Pc", rate: 145 },
  { name: "Green Kiwi", rate: 180 },
  { name: "Kinnow", rate: 60 },
  { name: "Elaichi Kela", rate: 45 },
];

test("what is typed leads the list, then the names that answer on a later word", () => {
  // Owner, 2 Jan 2027: "me agar 'ki' toh phle alphabetically aajaye aur fir dusre word ka."
  assert.deepEqual(
    filterBySearch(kiwis, "ki", fieldsOf, { order: "name" }).map((product) => product.name),
    ["Kinnow", "Kiwi 45 Pc", "Golden Kiwi", "Green Kiwi"],
  );
});

test("the same trend from the very first letter", () => {
  // "ye first letter se ye trend follow kre."
  assert.deepEqual(
    filterBySearch(kiwis, "k", fieldsOf, { order: "name" }).map((product) => product.name),
    ["Kinnow", "Kiwi 45 Pc", "Elaichi Kela", "Golden Kiwi", "Green Kiwi"],
  );
});

test("a whole word typed keeps every name that carries it, the leading one first", () => {
  assert.deepEqual(
    filterBySearch(kiwis, "kiwi", fieldsOf, { order: "name" }).map((product) => product.name),
    ["Kiwi 45 Pc", "Golden Kiwi", "Green Kiwi"],
  );
});

test("a name exactly as typed is still the only answer", () => {
  assert.deepEqual(
    filterBySearch([...kiwis, { name: "Kiwi", rate: 200 }], "kiwi", fieldsOf, { order: "name" }).map((p) => p.name),
    ["Kiwi"],
  );
});

test("the first word typed decides which name leads", () => {
  assert.deepEqual(
    filterBySearch(kiwis, "ki 45", fieldsOf, { order: "name" }).map((product) => product.name),
    ["Kiwi 45 Pc"],
  );
});

test("numbers in a name sort as numbers, not as letters", () => {
  const lots = [
    { name: "Lot 10", rate: 1 },
    { name: "Lot 2", rate: 1 },
    { name: "Lot 1", rate: 1 },
  ];
  assert.deepEqual(
    filterBySearch(lots, "lot", fieldsOf, { order: "name" }).map((lot) => lot.name),
    ["Lot 1", "Lot 2", "Lot 10"],
  );
});

test("without the name order a list keeps its own order", () => {
  assert.deepEqual(
    filterBySearch(kiwis, "ki", fieldsOf).map((product) => product.name),
    ["Golden Kiwi", "Kiwi 45 Pc", "Green Kiwi", "Kinnow"],
  );
});

test("the Products list puts the typed letters at the top", async () => {
  const { filterProductMasterList } = await import("./productMaster.js");
  const list = [
    { id: 1, product_name: "Golden Kiwi", active: true },
    { id: 2, product_name: "Kiwi 45 Pc", active: true },
    { id: 3, product_name: "Green Kiwi", active: true },
    { id: 4, product_name: "Kinnow", active: true },
  ];
  assert.deepEqual(
    filterProductMasterList(list, { search: "ki" }).map((product) => product.id),
    [4, 2, 1, 3],
  );
});
