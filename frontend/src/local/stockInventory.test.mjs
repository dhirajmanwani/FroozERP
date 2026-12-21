import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { sellFirstLotIds, withProductUnits } from "./stockInventory.js";
import {
  InventoryResponseContractError,
  STOCK_FILTER_DEFAULTS,
  activeStockFilterLabels,
  canonicalInventoryId,
  createLatestRequestGate,
  createStockFilters,
  findInventoryProduct,
  groupInventoryLotsByProduct,
  inventoryIdsEqual,
  normalizeInventoryAuditResponse,
  normalizeInventoryLotsResponse,
  normalizeInventoryProductsResponse,
  normalizeInventoryStatus,
  normalizeLocalInventorySnapshot,
  normalizeStockViewMode,
  resolveInventoryPresentation,
  resolveInventoryAuditEndpoint,
  resolveInventoryHydrationPolicy,
  summarizeInventoryLots,
  validateStockDateRange,
} from "./stockInventory.js";

const buildFixture = () => {
  const products = Array.from({ length: 25 }, (_, index) => ({
    id: `product-${index + 1}`,
    product_name: `Product ${index + 1}`,
    minimum_stock: index + 1,
  }));
  const quantities = Array.from({ length: 44 }, () => 20);
  quantities[0] += 303.55;
  const rawValue = quantities.reduce((sum, quantity, index) => sum + quantity * (200 + index), 0);
  const valueAdjustment = (282275 - rawValue) / quantities[0];
  const lots = quantities.map((quantity, index) => ({
    id: `lot-${index + 1}`,
    product_id: `product-${(index % 17) + 1}`,
    balance_qty: quantity,
    effective_cost_per_unit: index === 0 ? 200 + valueAdjustment : 200 + index,
    batch_status: "ACTIVE",
  }));
  return { products, lots };
};

test("canonical product IDs retain all 44 visible lots and 17 product rows", () => {
  const { products, lots } = buildFixture();
  const grouped = groupInventoryLotsByProduct(lots);
  const summary = summarizeInventoryLots(lots);
  assert.equal(grouped.size, 17);
  assert.equal(summary.lots, 44);
  assert.equal(summary.products, 17);
  assert.equal(summary.quantity, 1183.55);
  assert.ok(Math.abs(summary.stockValue - 282275) < 0.000001);
  assert.equal(findInventoryProduct(products, "product-7")?.minimum_stock, 7);
});

test("numeric-looking and canonical string identities never use lossy numeric coercion", () => {
  const products = [{ id: "product-276" }, { id: "276" }, { id: "product-aac83a1a" }];
  assert.equal(findInventoryProduct(products, "product-276")?.id, "product-276");
  assert.equal(findInventoryProduct(products, 276)?.id, "276");
  assert.equal(findInventoryProduct(products, "product-aac83a1a")?.id, "product-aac83a1a");
  assert.equal(inventoryIdsEqual("004", 4), false);
});

test("fresh and restored profile view modes normalize to supported values", () => {
  assert.equal(normalizeStockViewMode(null), "PRODUCT");
  assert.equal(normalizeStockViewMode("PRODUCT"), "PRODUCT");
  assert.equal(normalizeStockViewMode("lot"), "LOT");
  assert.equal(normalizeStockViewMode("CATEGORY"), "PRODUCT");
  assert.equal(normalizeStockViewMode("stale-restored-value"), "PRODUCT");
});

test("snapshot and HTTP response contracts reject malformed empty-success payloads", () => {
  const fixture = buildFixture();
  const normalized = normalizeLocalInventorySnapshot({ products: fixture.products, inventory_lots: fixture.lots });
  assert.equal(normalized.products.length, fixture.products.length);
  assert.equal(normalized.lots.length, fixture.lots.length);
  assert.equal(normalized.products[0].product_id, fixture.products[0].id);
  assert.equal(normalized.lots[0].batch_status, "ACTIVE");
  assert.equal(normalizeInventoryLotsResponse(fixture.lots).length, 44);
  assert.equal(normalizeInventoryLotsResponse({ inventory: fixture.lots }).length, 44);
  assert.equal(normalizeInventoryProductsResponse(fixture.products).length, 25);
  assert.throws(() => normalizeLocalInventorySnapshot({ products: [], inventory_lots: {} }), InventoryResponseContractError);
  assert.throws(() => normalizeInventoryProductsResponse({ rows: fixture.products }), InventoryResponseContractError);
  assert.throws(() => normalizeInventoryLotsResponse({ success: true }), InventoryResponseContractError);
  assert.throws(() => normalizeInventoryLotsResponse(null), InventoryResponseContractError);
});

test("row contracts require canonical IDs and finite stock values", () => {
  const fixture = buildFixture();
  const protocolLot = normalizeInventoryLotsResponse([{ ...fixture.lots[0], id: undefined, inventory_lot_id: "lot-protocol", batch_status: " cancelled " }])[0];
  assert.equal(protocolLot.id, "lot-protocol");
  assert.equal(protocolLot.batch_status, "CANCELLED");
  assert.equal(normalizeInventoryStatus(" inactive "), "INACTIVE");
  assert.throws(() => normalizeInventoryProductsResponse([{ product_name: "Missing ID" }]), /canonical ID/);
  assert.throws(() => normalizeInventoryLotsResponse([{ ...fixture.lots[0], product_id: "" }]), /canonical ID/);
  assert.throws(() => normalizeInventoryLotsResponse([{ ...fixture.lots[0], balance_qty: "not-a-number" }]), /finite available quantity/);
  assert.throws(() => normalizeInventoryLotsResponse([{ ...fixture.lots[0], purchase_rate: "NaN" }]), /invalid purchase_rate/);
});

test("audit rows are validated and malformed audit success is rejected", () => {
  assert.deepEqual(normalizeInventoryAuditResponse([{ id: "audit-1", action: "ADJUST" }]), [{ id: "audit-1", action: "ADJUST" }]);
  assert.throws(() => normalizeInventoryAuditResponse({ rows: [] }), InventoryResponseContractError);
  assert.throws(() => normalizeInventoryAuditResponse([null]), InventoryResponseContractError);
});

test("reversed stock dates are explicit and recoverable", () => {
  assert.equal(validateStockDateRange({ date_from: "2026-08-14", date_to: "2026-08-13" }), "Date From must not be after Date To. Correct the range or clear the date filters.");
  assert.equal(validateStockDateRange({ date_from: "2026-08-13", date_to: "2026-08-14" }), "");
  assert.equal(validateStockDateRange({ date_from: "", date_to: "2026-08-14" }), "");
});

test("latest request gate rejects stale asynchronous completions", () => {
  const gate = createLatestRequestGate();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
});

test("Tauri Auto inventory remains local-first and Local Only suppresses audit calls", () => {
  assert.deepEqual(resolveInventoryHydrationPolicy({ tauriRuntime: true }), {
    source: "LOCAL_SQLITE",
    requestLegacyInventory: false,
  });
  assert.deepEqual(resolveInventoryHydrationPolicy({ tauriRuntime: false }), {
    source: "HTTP",
    requestLegacyInventory: true,
  });
  assert.equal(resolveInventoryAuditEndpoint({ apiUrl: "http://127.0.0.1:5000", connectivityMode: "LOCAL_ONLY" }), "");
  assert.equal(resolveInventoryAuditEndpoint({ apiUrl: "http://127.0.0.1:5000/", connectivityMode: "AUTO" }), "http://127.0.0.1:5000/stock-inventory/audit");
});

test("loading, load failure, genuine empty, and ready inventory remain distinct", () => {
  assert.equal(resolveInventoryPresentation({ loadState: "loading", rowCount: 0 }).kind, "loading");
  const failure = resolveInventoryPresentation({ loadState: "error", loadError: "Snapshot is incompatible", rowCount: 0 });
  assert.equal(failure.kind, "error");
  assert.equal(failure.countLabel, "Unavailable");
  assert.equal(resolveInventoryPresentation({ loadState: "ready", rowCount: 0 }).kind, "empty");
  assert.equal(resolveInventoryPresentation({ loadState: "ready", rowCount: 17 }).kind, "ready");
});

test("clear defaults and active labels cover every effective embedded filter", () => {
  assert.deepEqual(createStockFilters(), STOCK_FILTER_DEFAULTS);
  const filters = {
    ...createStockFilters(),
    category: "Fruit",
    supplier: "Supplier A",
    dateType: "MOVEMENT",
    showEmpty: true,
    showInactive: true,
  };
  assert.deepEqual(
    activeStockFilterLabels(filters, { sortBy: "UPDATED_NEW" }).map(([key]) => key),
    ["category", "supplier", "dateType", "showEmpty", "showInactive", "sortBy"]
  );
});

test("App wires local products, explicit load state, and stock-owned range controls", () => {
  const source = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /stockReport: localInventorySnapshot\.products/);
  assert.match(source, /inventoryLoadState: "ready"/);
  assert.match(source, /loadError=\{data\.inventoryLoadError\}/);
  assert.match(source, /selectedReport === "stockInventory" \? null : reportFilterSummary/);
  assert.match(source, /selectedReport === "stockInventory" \? \(/);
  assert.match(source, /auditEndpoint=\{resolveInventoryAuditEndpoint\(\{ apiUrl: API_URL, connectivityMode \}\)\}/);
  assert.match(source, /No audit request was sent\./);
  assert.match(source, /const normalizedAudit = normalizeInventoryAuditResponse\(response\.data\)/);
  assert.doesNotMatch(source, /setAuditRows\(response\.data \|\| \[\]\)/);
  assert.match(source, /reportRequestGateRef\.current\.isCurrent\(requestGeneration\)/);
  assert.doesNotMatch(source, /fallback: reportsData/);
  assert.match(source, /stockDateRangeError && <div className="error-banner" role="alert">/);
  assert.match(source, /if \(tauriRuntime\) \{[\s\S]*loadLocalReferenceSnapshot/);
  assert.match(source, /if \(inventoryHydrationPolicy\.requestLegacyInventory\) \{[\s\S]*reportRequests\.push\(\{ key: "inventory"/);
  assert.match(source, /let nextStockReport = localInventorySnapshot\?\.products \|\| null/);
  assert.match(source, /let nextStockLots = localInventorySnapshot\?\.lots \|\| values\.inventory/);
  assert.doesNotMatch(source, /Number\(lot\.product_id\) === Number\(product\.product_id\)/);
  assert.doesNotMatch(source, /Number\(lot\.product_id\) === Number\(productId\)/);
});

test("product grouping keys stay canonical so lots cannot desync from their product row", () => {
  // Regression: productGroups keyed on String(lot.product_id) while
  // groupInventoryLotsByProduct keyed on canonicalInventoryId(lot.product_id).
  // Any non-canonical id made the two disagree, so the lot still counted toward
  // every summary tile while its product row vanished -> "Products: 0".
  const lots = [
    { id: "lot-1", product_id: " product-1 ", balance_qty: 10 },
    { id: "lot-2", product_id: "product-1", balance_qty: 5 },
  ];
  const grouped = groupInventoryLotsByProduct(lots);
  assert.equal(grouped.size, 1, "padded and clean ids must land in one bucket");
  assert.equal(grouped.get("product-1").length, 2);
  assert.equal(canonicalInventoryId(" product-1 "), "product-1");
  assert.equal(canonicalInventoryId(undefined), "");
});

test("App derives both sides of the product join with canonicalInventoryId", () => {
  const source = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /const key = canonicalInventoryId\(lot\.product_id\);/);
  assert.match(source, /filteredLotsByProduct\.get\(canonicalInventoryId\(product\.product_id\)\)/);
  assert.doesNotMatch(source, /const key = String\(lot\.product_id\);/);
  assert.doesNotMatch(source, /filteredLotsByProduct\.get\(String\(product\.product_id\)\)/);
});

test("filtered lots with no matching product row is an error state, never Products: 0", () => {
  const inconsistent = resolveInventoryPresentation({ loadState: "ready", rowCount: 0, filteredLotCount: 44 });
  assert.equal(inconsistent.kind, "error");
  assert.notEqual(inconsistent.countLabel, "0");
  assert.match(inconsistent.message, /could not be matched/i);
});

test("a genuinely empty filter result still reads as empty, not as an error", () => {
  const empty = resolveInventoryPresentation({ loadState: "ready", rowCount: 0, filteredLotCount: 0 });
  assert.equal(empty.kind, "empty");
  assert.equal(empty.countLabel, "0");
});

test("App passes the filtered lot count so the inconsistency guard can fire", () => {
  const source = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /filteredLotCount: filteredLots\.length/);
});

test("default filters never empty a populated in-stock fixture", () => {
  const { lots } = buildFixture();
  const defaults = createStockFilters();
  assert.equal(defaults.date_from, "");
  assert.equal(defaults.date_to, "");
  const survivors = lots.filter((lot) => Number(lot.balance_qty) > 0);
  assert.equal(survivors.length, lots.length, "default filters must not hide in-stock lots");
  assert.equal(groupInventoryLotsByProduct(survivors).size, 17);
});

test("a lot is counted in its product's unit, not in a nameless bucket", () => {
  const lots = [
    { id: "L-1", product_id: "7", balance_qty: 12.5 },
    { id: "L-2", product_id: "9", balance_qty: 40 },
  ];
  const products = [{ id: "7", unit: "KG" }, { id: "9", unit: "BOX" }];
  const resolved = withProductUnits(lots, products);
  assert.deepEqual(resolved.map((lot) => lot.unit), ["KG", "BOX"]);
  // The Stock tile added these two together and reported "52.5 UNIT", which is not a quantity of
  // anything -- 12.5 kilos and 40 boxes have no sum.
});

test("a lot that states its own unit keeps it", () => {
  // The device will carry each lot's own purchased unit in time; until then this fills the gap.
  // When it does arrive, this must not overwrite it -- a lot bought in kilos stays in kilos even
  // after its product is switched to boxes, which is the whole reason the lot's own unit matters.
  const resolved = withProductUnits(
    [{ id: "L-1", product_id: "7", unit: "KG" }],
    [{ id: "7", unit: "BOX" }],
  );
  assert.equal(resolved[0].unit, "KG");
});

test("nothing is invented when there is nothing to resolve from", () => {
  assert.deepEqual(withProductUnits([], [{ id: "7", unit: "KG" }]), []);
  const unknownProduct = withProductUnits([{ id: "L-1", product_id: "99" }], [{ id: "7", unit: "KG" }]);
  assert.equal(unknownProduct[0].unit, undefined, "a product this device has not pulled gives no unit");
  const blankUnit = withProductUnits([{ id: "L-1", product_id: "7" }], [{ id: "7", unit: "   " }]);
  assert.equal(blankUnit[0].unit, undefined, "a blank unit is not a unit");
  assert.deepEqual(withProductUnits(null, null), []);
});

test("product ids are matched canonically", () => {
  // CLAUDE.md: `"004"` and `4` are different entities, and this is a join.
  const padded = withProductUnits([{ id: "L-1", product_id: "004" }], [{ id: "4", unit: "KG" }]);
  assert.equal(padded[0].unit, undefined, "a different entity supplies no unit");
  const spaced = withProductUnits([{ id: "L-1", product_id: " 7 " }], [{ id: "7", unit: "KG" }]);
  assert.equal(spaced[0].unit, "KG");
});

test("the Stock Inventory screen resolves units once, for every reader", () => {
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /lots: rawLots = \[\]/, "the raw prop is renamed so nothing reads it by accident");
  assert.match(app, /withProductUnits\(rawLots, products\)/);
});

test("the Stock Inventory screen reads in the order the owner asked for", () => {
  // Search and filters first, the stock list before the date-range table. Done with CSS `order`
  // because these blocks are not the flat siblings they look like: reordering the JSX by hand
  // turned part of the lot table into plain text while the build still passed. The CSS can only
  // work while the class names it names are still on those three blocks, so both sides are pinned.
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../App.css", import.meta.url), "utf8");
  for (const className of ["stock-search-bar", "stock-inventory-toolbar", "stock-flow-block"]) {
    assert.match(app, new RegExp(`className="${className}`), `${className} is no longer in the markup`);
    assert.match(
      css,
      new RegExp(`\\.stock-inventory-report > \\.${className}\\s*\\{[^}]*order:`),
      `${className} has no order rule, so it falls back to markup order`,
    );
  }
  assert.match(
    css,
    /\.stock-inventory-report\s*\{[^}]*flex-direction:\s*column/,
    "order only applies inside a flex container",
  );
});

test("a lot that came in on a bill is corrected on the bill, not on the stock screen", async () => {
  const { lotQuantityBill, lotQuantityBillNote, CORRECT_COUNT_NOTE } = await import("./stockInventory.js");

  // The Products side writes `inventory_batches` and never `purchases`, so a quantity corrected
  // there moved the stock and left the bill stating the old figure and the old money. The owner:
  // "ek jagah pr sahi krte he toh b purchases me count vhi ka vhi rhta he."
  assert.deepEqual(lotQuantityBill({ purchase_id: 41, stock_source: "PURCHASE" }), { billId: "41" });
  // The column defaults to PURCHASE, so a lot with no source recorded is treated as one.
  assert.deepEqual(lotQuantityBill({ purchase_id: 41 }), { billId: "41" });
  assert.deepEqual(lotQuantityBill({ purchase_id: "004" }), { billId: "004" }, "ids stay opaque strings");

  // Opening stock has no bill behind it and no supplier owed, so it keeps every control.
  assert.equal(lotQuantityBill({ purchase_id: 41, stock_source: "OPENING_STOCK" }), null);
  assert.equal(lotQuantityBill({ stock_source: "PURCHASE" }), null, "and so does a lot with no bill id");
  assert.equal(lotQuantityBill({}), null);
  assert.equal(lotQuantityBill(null), null);

  // The note names both honest homes, which took a correction from the owner to get right: his
  // regular case is goods the supplier over-sent, which he returns -- and a return must take the
  // money off the bill, not only the stock.
  const note = lotQuantityBillNote({ purchase_id: 41 });
  assert.match(note, /purchase bill #41/);
  // Worded to match `backend/purchaseLotEdit.js`, which has refused this on the edit form since the
  // rule was written: one rule, one wording, said before the press as well as after it.
  assert.match(note, /can only be changed on the bill \(Purchases > All purchases > Edit\)/);
  assert.match(note, /waste entry/, "and spoiled fruit is the other case");
  assert.match(note, /supplier is still owed/);
  assert.equal(lotQuantityBillNote({ stock_source: "OPENING_STOCK", purchase_id: 41 }), "", "nothing to say about opening stock");

  assert.match(CORRECT_COUNT_NOTE, /typed in itself/, "what Correct count is left for");
});

test("App.jsx: the stock screen's quantity buttons point at the bill", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // Both quantity actions are gone on a bill's lot -- the owner chose removing them over greying
  // them out, so the screen offers two honest homes and no dead end.
  assert.match(app, /\{!lotQuantityBillNote\(lot\) && \(\s*<>/);
  assert.match(app, /openLotAction\("add", lot\)\} type="button">Add quantity</);
  assert.match(app, /openLotAction\("adjust", lot\)\} title=\{CORRECT_COUNT_NOTE\} type="button">Correct count</);
  assert.doesNotMatch(app, /title=\{lotQuantityBillNote\(lot\)/, "no tooltip-only explanation for a held button");
  // Edit stays: the lot's name, size and sale rate are this screen's own, not the bill's.
  assert.match(app, /onClick=\{\(\) => openLotAction\("edit", lot\)\} type="button">Edit</);
  // And the row says why, not only the button's tooltip.
  assert.match(app, /\{lotQuantityBillNote\(lot\) && <small className="cell-note">\{lotQuantityBillNote\(lot\)\}<\/small>\}/);
});

test("the stock list says what it is leaving out, because the opening state leaves plenty out", async () => {
  const { createStockFilters, stockHiddenLotsNote } = await import("./stockInventory.js");

  // Opening state: sold-out, cancelled and out-of-stock all dropped, and before this the chips said
  // nothing -- they only ever named what was switched on.
  const note = stockHiddenLotsNote(createStockFilters());
  assert.match(note, /^Hiding sold-out, cancelled and out-of-stock lots\./);
  assert.match(note, /Open filters to include them\./, "and where to change it");

  assert.equal(stockHiddenLotsNote({ ...createStockFilters(), showEmpty: true, status: "ALL" }),
    "Hiding cancelled lots. Open filters to include them.", "one left is one word, no stray comma");
  assert.equal(stockHiddenLotsNote({ ...createStockFilters(), showEmpty: true, showInactive: true, status: "ALL" }), "",
    "nothing hidden, nothing said");
  // A status that is itself an explicit choice is chipped already, so it is not repeated here.
  assert.equal(stockHiddenLotsNote({ showEmpty: true, showInactive: true, status: "OUT_OF_STOCK" }), "");
  assert.equal(stockHiddenLotsNote(null), "Hiding sold-out, cancelled and out-of-stock lots. Open filters to include them.",
    "a missing filter set is the defaults, not nothing hidden");
});

test("App.jsx: the stock filters are one panel in named groups, not two buttons", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // The screen had "Filters (n)" and "More" side by side with the same job split between them.
  assert.doesNotMatch(app, /setMoreOpen/, "the second disclosure and its state are gone");
  assert.doesNotMatch(app, /stock-toggle-row/, "and so is its container");
  assert.match(app, /\{moreFiltersLabel\(activeFilterChips\.length\)\}/, "worded as every other report");
  // Four named groups across the grid, in reading order.
  const groups = [...app.matchAll(/<p className="stock-filter-group-label">([^<]+)<\/p>/g)].map((match) => match[1]);
  assert.deepEqual(groups, ["Stock", "Dates", "Lots", "List"]);
  // The dropdown comes before the box that searches inside it.
  assert.ok(app.indexOf('<Field label="Lot">') < app.indexOf('<Field label="Search lots">'));
  // The audit trail is an action, so it left the filter panel for the button row.
  assert.match(app, /className="secondary-button compact-button" onClick=\{\(\) => openAudit\(\)\} type="button">Audit trail</);
  // And what the opening state hides is said without opening anything.
  assert.match(app, /\{stockHiddenLotsNote\(filters\) && <small className="cell-note no-print">/);
});

test("App.css: the stock filter panel's own rules do not fight each other", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  // A group heading spans the whole auto-fit grid.
  assert.match(css, /\.stock-filter-group-label \{[^}]*grid-column: 1 \/ -1;/);
  // A checkbox keeps its text beside it: the panel's label grid would have stacked them.
  assert.match(css, /\.stock-filter-row-secondary > label:not\(\.check-field\) \{/);
  // `.stock-search-bar` comes later and overrode every one of these on the one element that
  // carries both classes, so they were dead weight.
  const sticky = css.slice(css.indexOf(".sticky-report-filters {"));
  const stickyBlock = sticky.slice(0, sticky.indexOf("}"));
  assert.match(stickyBlock, /top: calc\(var\(--topbar-height, 0px\) \+ 10px\)/, "the pinned offset stays");
  for (const dead of ["padding:", "border-radius:", "background:", "backdrop-filter:", "align-items:"]) {
    assert.ok(!stickyBlock.includes(dead), `.sticky-report-filters should not set ${dead}`);
  }
});

test("Stock Inventory marks the oldest lot with stock of each product, and nothing else", () => {
  const lots = [
    { id: "1", product_id: "p1", purchase_date: "2026-12-18", remaining_qty: 5 },
    { id: "2", product_id: "p1", purchase_date: "2026-12-14", remaining_qty: 3 },
    { id: "3", product_id: "p1", purchase_date: "2026-12-10", remaining_qty: 0 },
    { id: "4", product_id: "p2", purchase_date: "2026-12-01", remaining_qty: 9 },
    { id: "5", product_id: "p3", purchase_date: "", remaining_qty: 4 },
    { id: "6", product_id: "p3", purchase_date: "2026-12-20", remaining_qty: 4 },
  ];
  const ids = sellFirstLotIds(lots, { balanceOf: (lot) => lot.remaining_qty, dateOf: (lot) => lot.purchase_date });
  assert.deepEqual([...ids].sort(), ["2"]);
});

test("an undated lot is never the one to sell first", () => {
  const lots = [
    { id: "a", product_id: "p1", purchase_date: "", remaining_qty: 5 },
    { id: "b", product_id: "p1", purchase_date: "", remaining_qty: 5 },
  ];
  assert.equal(sellFirstLotIds(lots, { balanceOf: (lot) => lot.remaining_qty, dateOf: (lot) => lot.purchase_date }).size, 0);
  assert.equal(sellFirstLotIds([]).size, 0);
});
