/**
 * One Waste report in place of five (owner, 3 Dec 2026: "kardo"). Daily Waste, Monthly Waste,
 * Product Wise Waste, Most Wasted Products and Waste Cost Report were two lists shown five ways:
 * Monthly Waste was the daily list under another name, Waste Cost was the daily list less a
 * column, and Most Wasted was the product list cut to ten. Now one report with a "View by" choice:
 * by day, by month (really grouped by month now) or by product, the costliest first.
 *
 * `dayRows` are the server's `wasteReport` (one row per day and waste type) and `productRows` its
 * `wasteProductReport` (one row per product). A cost or quantity the server did not send stays
 * unknown in a total ("—"), never 0.
 */

export const WASTE_VIEWS = Object.freeze([
  Object.freeze({ value: "DAY", label: "By day" }),
  Object.freeze({ value: "MONTH", label: "By month" }),
  Object.freeze({ value: "PRODUCT", label: "By product" }),
]);

export const WASTE_VIEW_HEADERS = Object.freeze({
  DAY: Object.freeze(["Date", "Type", "Entries", "Quantity", "Cost"]),
  MONTH: Object.freeze(["Month", "Type", "Entries", "Quantity", "Cost"]),
  PRODUCT: Object.freeze(["Product", "Quantity", "Cost"]),
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** Adds b to a; unknown stays unknown. */
const add = (a, b) => (a === null || b === null ? null : a + b);

const round = (value, places) => (value === null ? null : Number(value.toFixed(places)));

/** "2026-12" → "Dec 2026"; anything else as it came. */
export const wasteMonthLabel = (monthKey) => {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ""));
  if (!match) return String(monthKey || "");
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${month} ${match[1]}` : String(monthKey);
};

/** The view a value names, or "DAY". */
export const wasteView = (value) => (WASTE_VIEWS.some((view) => view.value === value) ? value : "DAY");

/**
 * The rows the chosen view lists. `dateOf(value)` turns a server date into the screen's day key
 * ("2026-12-03"), so a date sent as midnight UTC is not read as the day before.
 */
export const wasteReportRows = (view, { dayRows = [], productRows = [], dateOf = (value) => String(value || "").slice(0, 10) } = {}) => {
  const chosen = wasteView(view);
  if (chosen === "PRODUCT") {
    return (Array.isArray(productRows) ? productRows : [])
      .map((row) => ({ ...row, waste_quantity: finite(row?.waste_quantity), waste_cost: finite(row?.waste_cost) }))
      .sort((left, right) => (right.waste_cost ?? -Infinity) - (left.waste_cost ?? -Infinity)
        || (right.waste_quantity ?? -Infinity) - (left.waste_quantity ?? -Infinity));
  }
  const days = (Array.isArray(dayRows) ? dayRows : []).map((row) => ({
    ...row,
    day: row?.waste_date ? dateOf(row.waste_date) : "",
    entry_count: finite(row?.entry_count),
    waste_quantity: finite(row?.waste_quantity),
    waste_cost: finite(row?.waste_cost),
  }));
  if (chosen === "DAY") return days;
  const months = new Map();
  for (const row of days) {
    const month = row.day ? row.day.slice(0, 7) : "";
    const key = `${month}|${row.waste_type || ""}`;
    const current = months.get(key);
    if (!current) {
      months.set(key, { month, month_label: wasteMonthLabel(month), waste_type: row.waste_type, entry_count: row.entry_count, waste_quantity: row.waste_quantity, waste_cost: row.waste_cost });
      continue;
    }
    current.entry_count = add(current.entry_count, row.entry_count);
    current.waste_quantity = add(current.waste_quantity, row.waste_quantity);
    current.waste_cost = add(current.waste_cost, row.waste_cost);
  }
  return [...months.values()]
    .map((row) => ({ ...row, waste_quantity: round(row.waste_quantity, 3), waste_cost: round(row.waste_cost, 2) }))
    .sort((left, right) => (left.month === right.month ? String(left.waste_type || "").localeCompare(String(right.waste_type || "")) : (left.month < right.month ? 1 : -1)));
};

/** Totals for the tiles; null where any row's figure is unknown. */
export const wasteReportTotals = (rows = []) => {
  let cost = 0;
  let quantity = 0;
  let entries = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    cost = add(cost, finite(row?.waste_cost));
    quantity = add(quantity, finite(row?.waste_quantity));
    entries = row?.entry_count === undefined ? entries : add(entries, finite(row.entry_count));
  }
  return { cost: round(cost, 2), quantity: round(quantity, 3), entries };
};
