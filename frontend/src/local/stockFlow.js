/**
 * What moved through the shop's stock in the Report Center's dates (owner, 5 Dec 2026: "stock
 * report me ye nhi dikha rha he ki stock sold kitne hue he"): per product, what came in, what was
 * sold, what customers returned and what was wasted, from the server's `stockFlowReport`.
 *
 * The figures exist only on the server, so offline, after a failed load or when the section failed,
 * the answer is UNAVAILABLE with a sentence, never a table of zeros. Quantities are kept per unit:
 * kilograms and pieces are never added together.
 */

import { unitDisplayName } from "./productMaster.js";
import { filterBySearch } from "./searchMatch.js";

export const STOCK_FLOW_STATUS = Object.freeze({ READY: "READY", UNAVAILABLE: "UNAVAILABLE" });

const quantity = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 1000) / 1000 : null;
};

const unitKey = (unit) => String(unit ?? "").trim().toUpperCase() || "UNIT";

/** "12.500 kg • 30.000 pcs" for unit totals, "0" when nothing moved. */
export const formatStockFlowQuantity = (byUnit) => {
  const entries = [...(byUnit instanceof Map ? byUnit : new Map()).entries()].filter(([, value]) => value !== 0);
  if (!entries.length) return "0";
  return entries
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([unit, value]) => `${value.toLocaleString("en-IN", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} ${unitDisplayName(unit)}`)
    .join(" • ");
};

/**
 * `{ status, rows, totals, message }`. Each row: product name, unit, in, sold, returned, wasted and
 * net sold (sold less returned). `totals` maps each field to a Map of unit -> quantity.
 */
export const resolveStockFlow = (data = {}) => {
  const unavailable = (message) => Object.freeze({ status: STOCK_FLOW_STATUS.UNAVAILABLE, rows: [], totals: null, message });
  if (data?.offlineUnavailable) return unavailable("Sold, returned and wasted quantities need internet. The stock below is this computer's own.");
  if (data?.serverReportsError) return unavailable("Sold, returned and wasted quantities could not be loaded. Press Refresh stock to try again.");
  if (Array.isArray(data?.failedSections) && data.failedSections.includes("stockFlowReport")) {
    return unavailable("Sold, returned and wasted quantities could not be loaded. Press Refresh stock to try again.");
  }
  if (!Array.isArray(data?.stockFlowReport)) return unavailable("Sold, returned and wasted quantities have not loaded yet.");
  const totals = { in: new Map(), sold: new Map(), returned: new Map(), wasted: new Map(), netSold: new Map() };
  const rows = [];
  for (const row of data.stockFlowReport) {
    const values = {
      in: quantity(row?.in_qty),
      sold: quantity(row?.sold_qty),
      returned: quantity(row?.returned_qty),
      wasted: quantity(row?.wasted_qty),
    };
    if (Object.values(values).some((value) => value === null)) {
      return unavailable(`The quantities for ${String(row?.product_name || "a product")} came back unreadable, so none are shown.`);
    }
    values.netSold = Math.round((values.sold - values.returned) * 1000) / 1000;
    const unit = unitKey(row?.unit);
    for (const [field, value] of Object.entries(values)) {
      totals[field].set(unit, Math.round(((totals[field].get(unit) || 0) + value) * 1000) / 1000);
    }
    rows.push(Object.freeze({
      productId: row?.product_id ?? null,
      productGlobalId: row?.product_global_id ?? null,
      productName: String(row?.product_name || "").trim() || "Unnamed product",
      unit,
      unitLabel: unitDisplayName(unit),
      ...values,
    }));
  }
  rows.sort((left, right) => right.sold - left.sold || left.productName.localeCompare(right.productName, "en-IN", { sensitivity: "base" }));
  return Object.freeze({ status: STOCK_FLOW_STATUS.READY, rows: Object.freeze(rows), totals, message: "" });
};

/** Keeps the rows whose product name contains the search, as the stock table's search does. */
export const filterStockFlowRows = (rows, search) => {
  const term = String(search ?? "").trim().toLowerCase();
  const list = Array.isArray(rows) ? rows : [];
  return filterBySearch(list, term, (row) => [row.productName], { order: "name" });
};
