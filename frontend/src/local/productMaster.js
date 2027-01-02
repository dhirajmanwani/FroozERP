import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";
import { isSameProduct, productIdentityKeys } from "./productIdentity.js";
import { filterBySearch } from "./searchMatch.js";

/**
 * Presentation rules for the Product Master screen.
 *
 * The screen used to print `product.minimum_stock || 0`, `lot.purchase_rate || 0` and
 * `currency.format(Number(product.selling_rate))`, so a value the list simply did not carry showed
 * up as "0", "₹0.00" or "₹NaN" -- indistinguishable from a real zero, and a real zero is a business
 * fact (a lot sold out, an alert set at nothing). Here a missing value is "—" and a real 0 stays 0.
 */

export const MISSING_VALUE = "—";

// A number the field really holds, or null. `Number("")` and `Number(null)` are 0, so blanks are
// caught before the conversion rather than after it.
export const finiteOrNull = (value) => {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * The rate to show when a row carries two fields for it (cost: `purchase_rate` then
 * `effective_cost_per_unit`; sale: `temporary_sale_rate` then `selling_rate`).
 *
 * The screen chose between them with `||`, which passes over a 0 to the next field. That choice is
 * kept for positive values, so the figure shown does not change for any row that has one; only when
 * no field is positive does a real 0 win over "missing".
 */
export const pickRate = (...values) => {
  const numbers = values.map(finiteOrNull);
  const positive = numbers.find((number) => number !== null && number > 0);
  if (positive !== undefined) return positive;
  const present = numbers.find((number) => number !== null);
  return present === undefined ? null : present;
};

// First field that holds a number, 0 included -- the `??` choice, made on numbers rather than on
// "not null", so "" or "abc" falls through instead of rendering as 0 or NaN.
export const pickQuantity = (...values) => {
  const present = values.map(finiteOrNull).find((number) => number !== null);
  return present === undefined ? null : present;
};

export const formatOptionalMoney = (value, formatter) => {
  const number = finiteOrNull(value);
  return number === null ? MISSING_VALUE : formatter.format(number);
};

// Quantities carry three decimals everywhere in the ERP; shown with all three so a column lines up.
export const formatOptionalQuantity = (value) => {
  const number = finiteOrNull(value);
  return number === null
    ? MISSING_VALUE
    : number.toLocaleString("en-IN", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
};

// Counts (lots, products in a category) are whole numbers.
export const formatOptionalCount = (value) => {
  const number = finiteOrNull(value);
  return number === null ? MISSING_VALUE : number.toLocaleString("en-IN", { maximumFractionDigits: 0 });
};

export const PRODUCT_UNITS = [
  ["KG", "Kg"],
  ["BOX", "Box"],
  ["PIECE", "Piece"],
  ["DOZEN", "Dozen"],
];

// Spellings older rows and imports carry for the same four units ("222.000 PCS" beside
// "68.000 Kg" read as two different systems).
const UNIT_SPELLINGS = Object.freeze({ PCS: "PIECE", PC: "PIECE", PIECES: "PIECE", NOS: "PIECE", KGS: "KG", BOXES: "BOX", DOZ: "DOZEN" });

// The stored value stays as it is ("KG"); this is only the word on screen.
export const unitDisplayName = (unit) => {
  const raw = String(unit ?? "").trim();
  if (!raw) return MISSING_VALUE;
  const code = UNIT_SPELLINGS[raw.toUpperCase()] || raw.toUpperCase();
  const known = PRODUCT_UNITS.find(([value]) => value === code);
  return known ? known[1] : raw;
};

// The rule the stock reports use (`current_stock <= minimum_stock`), but only when both numbers are
// really there: a product the list sent without a stock figure is not "low", it is unknown.
export const isLowStock = (product) => {
  const stock = finiteOrNull(product?.current_stock);
  const minimum = finiteOrNull(product?.minimum_stock);
  return stock !== null && minimum !== null && stock <= minimum;
};

export const isActiveRecord = (record) => record?.active !== false;

const normalizedText = (value) => String(value ?? "").trim().toLowerCase();

export const productCategoryLabel = (product) => (
  String(product?.category_name || product?.category || "").trim()
);

/**
 * Does the product sit in this category?
 *
 * By id when the product carries one (compared as opaque strings, never `Number()`-ed), and by name
 * as well, because a legacy row can carry only the category's name, and the device snapshot and the
 * cloud list number categories differently. Category names are unique (the save refuses a
 * duplicate), so a name match cannot pick up a different category.
 */
export const productInCategory = (product, category) => {
  if (!category) return true;
  if (canonicalInventoryId(product?.category_id) !== "" && inventoryIdsEqual(product.category_id, category.id)) return true;
  const wanted = normalizedText(category.category_name);
  return wanted !== "" && normalizedText(productCategoryLabel(product)) === wanted;
};

export const PRODUCT_STATUS_FILTERS = [
  ["active", "Active"],
  ["inactive", "Inactive"],
  ["all", "All"],
];

const matchesStatus = (product, status) => {
  if (status === "active") return isActiveRecord(product);
  if (status === "inactive") return !isActiveRecord(product);
  return true;
};

/**
 * The number this product is known by: its own `product_code`, and nothing else.
 *
 * ## The mistake this replaces, because it is worth not repeating
 *
 * The owner asked for "har product ka code system apne aap generate kare ... abhi jo existing he
 * uske b". The first attempt answered that there was nothing to generate -- the cloud already
 * stamps every product with a number, so the code was `String(product.id)`, "simply never shown".
 *
 * That reasoning was wrong, and it was wrong in the one way `CLAUDE.md` warns about twice. A
 * product's `id` is opaque, and the app's product list is filled from **two** places: the cloud
 * over HTTP, where `id` is a number like 7, and the device's own SQLite snapshot, where a product's
 * `id` is its `global_id` -- a long opaque string (`local_db.rs`, the reference-bootstrap upsert:
 * `global_id` first, `id` only as a fallback). The desktop app is local-first, so the snapshot
 * usually wins, and the "code" on the owner's counter was never a number at all. He typed numbers
 * into POS all morning and nothing matched, and the search change that was supposed to fix it could
 * not: it was comparing against the wrong thing.
 *
 * So the code is now a real field, assigned by the cloud, unique per company, stable, never reused,
 * and backfilled for every product that already existed. One number, the same online and offline.
 *
 * Returned as text, because that is what a person types and what a cell renders. The value itself
 * is never run through `Number()` on the way to being compared -- `CLAUDE.md` forbids that on ids
 * and the habit is what produced the bug above.
 *
 * A product with no code yet -- a device that has not synced since this field arrived -- returns
 * "", which every caller shows as a missing-value marker. Never the `id`, and never 0: a wrong
 * code is far worse than a visibly absent one, and `CLAUDE.md` is explicit that an error must not
 * render as zero.
 */
export const productCode = (product) => {
  const code = product?.product_code;
  if (code === null || code === undefined) return "";
  return String(code).trim();
};

/**
 * Does this product's code answer to what was typed?
 *
 * Whole, never a substring: typing "7" means product 7, and a list that also offered 7, 17, 27 and
 * 70 would be worse than no code search at all.
 *
 * Exported because the counter needs the same rule. The code was built into the Products list and
 * the printable list and left out of POS, which is where it is actually used -- the owner, 10 Dec
 * 2026: "product code pos se sync nhi kr rhe, vha daal rha hu number toh nhi aa rha". Nothing was
 * out of sync; POS had never been taught to look at the code. One definition now, so the two
 * screens cannot disagree about what a code matches.
 */
export const matchesProductCode = (product, searchText) => {
  const wanted = String(searchText ?? "").trim().toLowerCase();
  if (!wanted) return false;
  return productCode(product).toLowerCase() === wanted;
};

// Same fields the list searched before, so a search that found a product still finds it.
// Same fields as before, split into what a product is CALLED and what it merely carries, so a
// typed "45" answers with the products named 45 before the ones priced at 45 (local/searchMatch.js).
const productSearchFields = (product) => ({
  primary: [
    product.product_name,
    productCode(product),
    product.barcode,
    product.category_name,
    product.category,
  ],
  secondary: [
    product.origin_type,
    product.selling_rate,
    isActiveRecord(product) ? "active" : "inactive",
    product.unit,
    unitDisplayName(product.unit),
  ],
});

/**
 * The products table's rows. The header tiles count from the same `products` array with the same
 * `isActiveRecord` test, so the table and the tiles cannot disagree about what "active" means.
 */
export const filterProductMasterList = (products, { search = "", category = null, status = "active" } = {}) => {
  const allowed = (Array.isArray(products) ? products : []).filter((product) => (
    matchesStatus(product, status)
    && productInCategory(product, category)
  ));
  return filterBySearch(allowed, search, productSearchFields, { order: "name" });
};

/**
 * What the empty products table says. "No matching items found." used to cover every case, so an
 * owner with no products yet was told their search had failed.
 */
export const productListEmptyMessage = ({ totalCount = 0, search = "", filtered = false } = {}) => {
  const searchText = String(search ?? "").trim();
  if (searchText) return `No products match "${searchText}".`;
  if (!totalCount) return "No products yet. Add your first product.";
  if (filtered) return "No products match the chosen category and status.";
  return "No products to show.";
};

export const lotListEmptyMessage = ({ totalCount = 0, search = "", showSoldOut = false } = {}) => {
  const searchText = String(search ?? "").trim();
  if (!totalCount) return "This product has no stock lots yet.";
  if (searchText) return `No lots match "${searchText}".`;
  if (!showSoldOut) return "No lots in stock. Tick \"Show sold-out lots\" to see the rest.";
  return "No lots to show.";
};

export const productCountSummary = (products) => {
  const list = Array.isArray(products) ? products : [];
  const active = list.filter(isActiveRecord).length;
  return { active, total: list.length, note: `${active} active of ${list.length}` };
};

/**
 * May "Add stock lot" save to the lots card that is open?
 *
 * The new-lot save sends to the product being edited when there is one, and to the open lots card
 * only when there is not. Open product B's lots while editing product A and the lot would be written
 * to A while the owner is looking at B. Until the edit is finished or cancelled the card does not
 * offer the button.
 */
export const lotPanelMatchesEdit = ({ editingProductId = null, editingProductKeys = [], lotPanelProduct = null } = {}) => {
  if (!lotPanelProduct) return false;
  if (canonicalInventoryId(editingProductId) === "") return true;
  const keys = Array.isArray(editingProductKeys) && editingProductKeys.length > 0
    ? editingProductKeys
    : productIdentityKeys({ id: editingProductId });
  return isSameProduct(lotPanelProduct, keys);
};

/**
 * The product list as plain text, for pasting into WhatsApp or a notepad.
 *
 * Asked for right after the Code column landed: "product k code ki list chahiye ho toh? vo b hona
 * chahiye." A code nobody can carry out of the screen is a code nobody uses.
 *
 * Text rather than a file on purpose. It is the one format that reaches every place a shopkeeper
 * actually wants it -- the shop's WhatsApp group, a note on the phone, a printout from Notepad --
 * with nothing to install and nothing to open. The price list on the dashboard already works this
 * way, and this follows it so the two read alike.
 *
 * Takes the products it is given, which is the filtered list the person is looking at: a search for
 * "juice" copies the juices, not all fifty-four. What you see is what you get is the whole point.
 *
 * Codes are padded to a common width so the names line up in a monospaced paste, and the list is
 * ordered by code, because a list you read to look something up is ordered by the thing you look
 * it up by. A product with no code (which should not happen, but silence is not a crash) is listed
 * last under a dash rather than dropped -- a missing product is harder to notice than an odd one.
 */
export const productCodeListText = (products = [], { title = "Product codes" } = {}) => {
  const rows = (Array.isArray(products) ? products : []).map((product) => ({
    code: productCode(product),
    name: String(product?.product_name ?? "").trim() || "Unnamed product",
    unit: unitDisplayName(product?.unit),
  }));
  if (rows.length === 0) return "";
  rows.sort((left, right) => {
    if (!left.code) return 1;
    if (!right.code) return -1;
    const byNumber = Number(left.code) - Number(right.code);
    // Numeric where both are numbers, and by text otherwise: an id is an opaque string and a shop
    // that ever carries a non-numeric one must still get a stable, readable order.
    if (Number.isFinite(byNumber) && byNumber !== 0) return byNumber;
    return left.code.localeCompare(right.code, undefined, { numeric: true });
  });
  const width = rows.reduce((longest, row) => Math.max(longest, row.code.length), 1);
  const lines = rows.map((row) => {
    const code = (row.code || "-").padStart(width, " ");
    return `${code}  ${row.name}${row.unit ? ` (${row.unit})` : ""}`;
  });
  return [`${title} (${rows.length})`, "", ...lines].join("\n");
};

/**
 * The code list split into printable pages.
 *
 * Kept here, away from the PDF library, because the only part worth pinning is the arithmetic: a
 * list of fifty-four products must not lose its last four to a page break nobody counted, and a
 * heading must not be orphaned on a page of its own. Everything else is jsPDF's business.
 */
export const codeListPages = (text = "", linesPerPage = 46) => {
  const lines = String(text ?? "").split("\n");
  const perPage = Math.max(1, Math.floor(Number(linesPerPage) || 0) || 1);
  if (lines.length === 1 && lines[0] === "") return [];
  const pages = [];
  for (let index = 0; index < lines.length; index += perPage) {
    pages.push(lines.slice(index, index + perPage));
  }
  return pages;
};
