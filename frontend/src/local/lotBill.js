import { inventoryIdsEqual } from "./stockInventory.js";

/**
 * A stock lot that came from a purchase bill is changed on the bill (3 Dec 2026).
 *
 * The owner changed a lot's supplier in Product Master > Stock lots and it changed nowhere else:
 * the bill, the supplier's account and the reports all read the bill. "Ek jagah change mtlb har
 * jagah change." So a bill's lot shows what the bill owns (supplier, lot name, grade, quantity,
 * cost, date) as read-only with a button to edit the bill, where one change reaches everywhere; the
 * lot keeps its own sale price and notes. The server refuses the rest too (backend/purchaseLotEdit.js).
 */

const text = (value) => String(value ?? "").trim();

/** Whether the lot came from a purchase bill. */
export const lotFromPurchaseBill = (lot) => text(lot?.purchase_id) !== "";

/**
 * The supplier the bill names when the lot names another (a lot changed on its own before this
 * fix), else "". Compared by id when both have one, by name otherwise.
 */
export const lotBillSupplierDiffers = (lot) => {
  if (!lotFromPurchaseBill(lot)) return "";
  const billName = text(lot.bill_supplier_name);
  const hasBillId = text(lot.bill_supplier_id) !== "";
  const hasLotId = text(lot.supplier_id) !== "";
  if (!hasBillId && !billName) return "";
  const differs = hasBillId && hasLotId
    ? !inventoryIdsEqual(lot.bill_supplier_id, lot.supplier_id)
    : billName.toLowerCase() !== text(lot.supplier_name).toLowerCase();
  return differs ? (billName || "another supplier") : "";
};

/**
 * What the Edit lot form sends. A bill's lot sends only its own fields, so nothing the bill owns
 * is ever changed on the lot alone; any other lot sends the whole form as before.
 */
export const lotEditRequest = (lot, draft = {}, { supplierName = null } = {}) => {
  /*
   * The quality and the "alag bechna hai" mark go with every shape of this request, a bill's lot
   * included (25 Dec 2026). They are facts about what the crates turned out to be when they were
   * opened, not figures on a bill: they move no money, touch no supplier account and change no
   * report, so there is nothing to send back to the bill to be corrected there.
   */
  const lotOwnFacts = {
    quality_grade: text(draft.quality_grade),
    sell_separately: draft.sell_separately === true,
  };
  if (lotFromPurchaseBill(lot)) {
    return { ...lotOwnFacts, sale_rate: draft.sale_rate, remarks: draft.remarks, reason: text(draft.reason) || "Lot sale price or notes edited" };
  }
  return {
    ...lotOwnFacts,
    lot_name: draft.lot_name,
    lot_size: draft.lot_size,
    supplier_id: draft.supplier_id || null,
    supplier_name: supplierName,
    purchase_qty: draft.purchase_qty,
    purchase_rate: draft.purchase_rate,
    sale_rate: draft.sale_rate,
    opening_stock_date: draft.opening_stock_date,
    remarks: draft.remarks,
    reason: text(draft.reason) || "Opening stock lot edited",
  };
};

/** The rows of the lot's bill among `rows` (Purchases' item rows), or []. */
export const lotBillRows = (lot, rows = []) =>
  (lotFromPurchaseBill(lot) ? (Array.isArray(rows) ? rows : []).filter((row) => inventoryIdsEqual(row?.id, lot.purchase_id)) : []);
