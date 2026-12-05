/**
 * Which product a stock lot belongs to, for the Waste screen's "Stock" figure, and the product id
 * a waste entry is sent with.
 *
 * A product and its lots can each carry either form of id. The cloud list has the server's numeric
 * id beside a `global_id` ("product-12"); the device's SQLite snapshot carries only the global id,
 * and carries it as `id` — and a lot's `product_id` is whichever form its own loader had. Keyed on
 * one form only, the Waste dropdown showed "Stock 0" for a product whose lots named it the other
 * way, and the save sent `Number("product-12")`, which is NaN.
 */
import { canonicalInventoryId } from "./stockInventory.js";
import { productIdentityKeys } from "./productIdentity.js";

/**
 * A function from a lot to the canonical id of the product row it belongs to (that row's own
 * `id`), or "" when no listed product claims it. Matched through every identity the product row
 * is known by, so "12", "product-12" and the snapshot's global id all land on the same row.
 */
export const productStockKeyResolver = (products = []) => {
  const index = new Map();
  for (const product of Array.isArray(products) ? products : []) {
    const own = canonicalInventoryId(product?.id);
    if (!own) continue;
    for (const key of productIdentityKeys(product)) {
      if (!index.has(key)) index.set(key, own);
    }
  }
  return (lot) => {
    for (const value of [lot?.product_id, lot?.product_global_id]) {
      const key = canonicalInventoryId(value);
      if (key && index.has(key)) return index.get(key);
    }
    return "";
  };
};

/** The waste entry's product id: exactly the id picked, as an opaque string. Never `Number()`. */
export const wasteEntryProductId = (value) => canonicalInventoryId(value);

/**
 * Which lot a waste came from (5 Dec 2026, "waste management me ... vo nhi aa rha ki konsa lot he
 * jisme se waste hua he"). The register only named the product, and the stock was always taken from
 * the oldest lot first, so a crate gone bad in a newer lot came off the wrong one.
 */

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const qty = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 1000) / 1000 : 0;
};
const lotNameOf = (lot) => text(lot?.lot_name) || text(lot?.lot_no) || text(lot?.batch_no);

/**
 * The lots of `productId` the waste may come from: the product's lots (any form of its id) with
 * stock left and not cancelled, oldest first, as `{ id, label, left }`. `products` is the product
 * list, for matching a lot that names its product by the other form of id.
 */
export const wasteLotChoices = ({ inventory = [], products = [], productId, unit = "" } = {}) => {
  const target = canonicalInventoryId(productId);
  if (!target) return [];
  const keyFor = productStockKeyResolver(products);
  const unitWord = text(unit).toLowerCase() === "kg" ? "kg" : text(unit).toLowerCase();
  return (Array.isArray(inventory) ? inventory : [])
    .filter((lot) => (keyFor(lot) || canonicalInventoryId(lot?.product_id)) === target)
    .filter((lot) => text(lot?.batch_status || lot?.status).toUpperCase() !== "CANCELLED" && !lot?.deleted_at)
    .map((lot) => ({ lot, left: qty(lot?.remaining_qty ?? lot?.balance_qty) }))
    .filter(({ left }) => left > 0)
    .sort((a, b) => text(a.lot?.purchase_date || a.lot?.created_at).localeCompare(text(b.lot?.purchase_date || b.lot?.created_at))
      || canonicalInventoryId(a.lot?.id).localeCompare(canonicalInventoryId(b.lot?.id)))
    .map(({ lot, left }) => {
      const name = lotNameOf(lot) || `Lot of ${text(lot?.purchase_date || lot?.created_at).slice(0, 10) || "unknown date"}`;
      return { id: canonicalInventoryId(lot?.id), label: `${name} · ${left}${unitWord ? ` ${unitWord}` : ""} left`, left };
    });
};

/**
 * The register's Lot cell for one entry: "Lot A" or "Lot A 2 kg, Lot B 1 kg" when it took from
 * several. An entry saved before lots were recorded says so; it is never guessed.
 */
export const describeWasteLots = (entry, unit = "") => {
  const allocations = entry?.lot_allocations;
  if (allocations === null || allocations === undefined) return { text: "Not recorded", recorded: false };
  const rows = Array.isArray(allocations) ? allocations : [];
  if (rows.length === 0) return { text: "Not recorded", recorded: false };
  const unitWord = text(unit).toLowerCase() === "kg" ? "kg" : text(unit).toLowerCase();
  const name = (row) => text(row?.lot_name) || `Lot ${text(row?.inventory_batch_id) || "?"}`;
  if (rows.length === 1) return { text: name(rows[0]), recorded: true };
  return { text: rows.map((row) => `${name(row)} ${qty(row?.quantity)}${unitWord ? ` ${unitWord}` : ""}`).join(", "), recorded: true };
};
