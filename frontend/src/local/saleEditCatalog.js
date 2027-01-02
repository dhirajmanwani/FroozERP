import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

/**
 * The products and lots a bill is edited against, read from the same place as the bill itself.
 *
 * A cloud bill (`GET /sales/:id`) names its fruit and lot by the cloud's numbers (`5`, `57`). This
 * computer's SQLite names the same fruit and lot by their global ids (`product-5`,
 * `inventory-lot-57`, or a uuid). The edit window used to take its lot list from whatever the app
 * happened to hold — on the desktop that is this computer's SQLite, refreshed by POS and the
 * Dashboard — so a cloud bill's papaya (`5`) matched none of the lots (`product-5`) and the Lot
 * column offered nothing but "Oldest lot first". Both lists now come from the bill's own side.
 */
export const SALE_EDIT_CATALOG_SOURCE = Object.freeze({ CLOUD: "CLOUD", LOCAL: "LOCAL" });

const rows = (value) => (Array.isArray(value) ? value : []);

export const buildSaleEditCatalog = ({ source, products, lots } = {}) => ({
  source,
  status: "ready",
  message: "",
  products: rows(products),
  lots: rows(lots),
});

/**
 * The list could not be read. Said as that, never as a bill whose fruit has no lots: the window
 * still opens (the bill's own lot stays on its line) and the Lot column says why it has no choices.
 */
export const failedSaleEditCatalog = ({ source, error, products = [] } = {}) => {
  const detail = String(error?.response?.data?.message || error?.message || "").trim();
  return {
    source,
    status: "error",
    message: `The lots could not be loaded${detail ? ` (${detail})` : ""}. Close this window and open the bill again to choose a lot.`,
    products: rows(products),
    lots: [],
  };
};

const finiteOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

// Explicit checks, not `??`: a lot with 0 left is a real 0 and must not fall through to the alias.
const lotBalance = (lot) => finiteOrNull(lot?.remaining_qty) ?? finiteOrNull(lot?.balance_qty) ?? 0;

const lotIsOpen = (lot) => !["CANCELLED", "INACTIVE"].includes(String(lot?.batch_status || "ACTIVE").trim().toUpperCase())
  && !lot?.deleted_at;

/**
 * Lots a line of this product may be moved to: open, with stock left. Two lots are kept even when
 * sold out or closed, so the box can show them: the one chosen now (`currentLotId`), and the one
 * the bill was made from (`billLotId`), which is flagged `onBill`.
 */
export const saleEditLotChoices = (lots, productId, { currentLotId = "", billLotId = "" } = {}) => {
  const current = canonicalInventoryId(currentLotId);
  const billed = canonicalInventoryId(billLotId);
  const choices = [];
  for (const lot of rows(lots)) {
    if (!inventoryIdsEqual(lot?.product_id, productId)) continue;
    const onBill = billed !== "" && inventoryIdsEqual(lot?.id, billed);
    const chosen = current !== "" && inventoryIdsEqual(lot?.id, current);
    if (!onBill && !chosen && !(lotIsOpen(lot) && lotBalance(lot) > 0)) continue;
    choices.push({ lot, onBill, available: Math.max(lotBalance(lot), 0) });
  }
  return {
    choices,
    // The line names a lot this list does not hold (another shop's, or one gone from the list).
    currentMissing: current !== "" && !choices.some((choice) => inventoryIdsEqual(choice.lot?.id, current)),
  };
};

const quantityText = (value) => Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });

export const saleEditLotLabel = ({ lot, onBill, available }) => {
  const name = lot?.lot_name || lot?.batch_no || `Lot #${lot?.id}`;
  const size = lot?.lot_size ? ` / ${lot.lot_size}` : "";
  return `${name}${size} - Avl ${quantityText(available)}${onBill ? " (on this bill)" : ""}`;
};

/**
 * How a line of the reopened bill names its stock: one named lot, or the mixed pile.
 *
 * A pile line (25 Dec 2026, `local/loosePileSale.js`) came off several crates oldest first, and
 * carries `lot_allocations` saying which. The row it is read back from still holds ONE `lot_id` --
 * `local_pos_invoice_items.lot_id` is NOT NULL, so it keeps the first of the line's lots -- and the
 * edit window used to show that id as though the cashier had picked that crate. Saving then sent
 * the line's whole quantity against that one lot: either refused ("Selected lot does not have
 * enough local stock"), because the first crate never held the whole line, or, when it happened to
 * hold it, accepted with the kilos taken off the wrong crate.
 *
 * So a pile line reopens as the pile it is: no lot chosen ("Oldest lot first"), with the split
 * carried through untouched. The device recomputes it on save against the shelf as it was before
 * the bill (`src-tauri/src/local_db.rs`), which is what lets the quantity be changed at all.
 */
export const saleEditLineLots = (item) => {
  const allocations = rows(item?.lot_allocations).filter((entry) => canonicalInventoryId(entry?.lot_id) !== "");
  if (allocations.length > 0) {
    return { inventory_batch_id: "", bill_lot_id: "", lot_allocations: allocations };
  }
  const billedLot = item?.inventory_batch_id || item?.lot_id || "";
  return { inventory_batch_id: billedLot, bill_lot_id: billedLot, lot_allocations: null };
};

/**
 * What a line carries once the operator has touched its lot or its fruit: the split is dropped,
 * because it described the lots the line used to come off. Picking a lot pins the line to it;
 * choosing "Oldest lot first" leaves it with no lot at all, which the device reads as the pile and
 * allocates afresh -- the same thing the till does for a pile line, and the cloud for a synced one.
 */
export const saleEditLineAfterLotChange = (lotId) => ({
  inventory_batch_id: lotId || "",
  lot_allocations: null,
});
