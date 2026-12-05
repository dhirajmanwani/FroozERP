/**
 * Profit with the day's expenses taken off.
 *
 * The desktop dashboard works profit out from this computer's own sales, and expenses live only on
 * the server. Before this, "Today's Profit" was the sales profit alone, the "Daily Expense Trend"
 * chart was always empty, and the "Net Profit Trend" chart, captioned "Profit After Expenses",
 * plotted the sales profit with nothing taken off. An expense entered in Expenses reduced nothing on
 * the dashboard (4 Dec 2026, "expense toh entry ho rhe he pr vo less nhi kr rhe").
 *
 * An expense figure this computer could not get is never read as zero: the profit is then shown as
 * it is, labelled "before expenses", and the net-profit chart says it needs the expenses.
 *
 * Waste at cost is a loss too (5 Dec 2026, "waste ... profit me nhi judh rha"): taken off with the
 * expenses when known; when it could not be read the note says waste is not in the figure.
 */

const finite = (value) => {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const dateKey = (value) => String(value || "").trim().slice(0, 10);

/**
 * The "Today's Profit" tile: `{ value, note }`. `value` is `null` when the profit itself is unknown.
 * `format` turns a number into money text for the note.
 */
export const todayProfitTile = ({ profit, expenses, waste, profitNote = "", missingNote = "", format = (n) => String(n) } = {}) => {
  const knownProfit = finite(profit);
  if (knownProfit === null) return { value: null, note: missingNote, afterExpenses: false };
  const knownExpenses = finite(expenses);
  const caveat = String(profitNote || "").trim();
  if (knownExpenses === null) {
    const why = missingNote ? `expenses: ${missingNote.charAt(0).toLowerCase()}${missingNote.slice(1)}` : "expenses not loaded yet";
    return {
      value: knownProfit,
      note: [`Before expenses (${why})`, caveat].filter(Boolean).join(". "),
      afterExpenses: false,
    };
  }
  const knownWaste = finite(waste);
  const wastePart = knownWaste === null ? "" : knownWaste > 0 ? ` − waste ${format(knownWaste)}` : "";
  return {
    value: roundMoney(knownProfit - knownExpenses - (knownWaste ?? 0)),
    note: [
      `Sales profit ${format(knownProfit)} − expenses ${format(knownExpenses)}${wastePart}`,
      knownWaste === null ? "Waste not counted (not loaded)" : "",
      caveat,
    ].filter(Boolean).join(". "),
    afterExpenses: true,
  };
};

/**
 * Day by day: sales profit less that day's expenses, for every day that has either. A day with an
 * expense and no sale is a loss and is shown, not skipped.
 */
export const netProfitTrend = (profitTrend = [], expenseTrend = [], wasteTrend = []) => {
  const days = new Map();
  const row = (date) => {
    const key = dateKey(date);
    if (!days.has(key)) days.set(key, { date: key, grossProfit: 0, expenses: 0, waste: 0 });
    return days.get(key);
  };
  for (const entry of Array.isArray(wasteTrend) ? wasteTrend : []) {
    if (!dateKey(entry?.date)) continue;
    row(entry.date).waste += finite(entry.waste) ?? 0;
  }
  for (const entry of Array.isArray(profitTrend) ? profitTrend : []) {
    if (!dateKey(entry?.date)) continue;
    row(entry.date).grossProfit += finite(entry.grossProfit) ?? 0;
  }
  for (const entry of Array.isArray(expenseTrend) ? expenseTrend : []) {
    if (!dateKey(entry?.date)) continue;
    row(entry.date).expenses += finite(entry.expenses) ?? 0;
  }
  return [...days.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((day) => ({
      date: day.date,
      grossProfit: roundMoney(day.grossProfit),
      expenses: roundMoney(day.expenses),
      waste: roundMoney(day.waste),
      netProfit: roundMoney(day.grossProfit - day.expenses - day.waste),
    }));
};

/**
 * The desktop's own analytics with the server's expenses (and purchases) brought in. Profit and
 * sales stay this computer's. `server` is the server's `/dashboard-analytics` answer, or null when
 * it could not be read; then the expense and net-profit charts are marked unavailable.
 */
export const mergeServerExpenses = (local = {}, server = null) => {
  const expenseTrend = Array.isArray(server?.expenseTrend) ? server.expenseTrend : null;
  if (!expenseTrend) {
    return { ...local, expenseTrend: [], netProfitTrend: [], expensesUnavailable: true };
  }
  const purchasesByDay = new Map(
    (Array.isArray(server?.purchaseSalesComparison) ? server.purchaseSalesComparison : [])
      .map((entry) => [dateKey(entry?.date), finite(entry?.purchases)]),
  );
  const comparison = Array.isArray(local.purchaseSalesComparison) ? local.purchaseSalesComparison : [];
  const comparisonDays = new Map(comparison.map((entry) => [dateKey(entry.date), { ...entry }]));
  for (const [date, purchases] of purchasesByDay) {
    if (!date || purchases === null) continue;
    const entry = comparisonDays.get(date) || { date, sales: 0, purchases: 0 };
    entry.purchases = purchases;
    comparisonDays.set(date, entry);
  }
  return {
    ...local,
    expenseTrend: expenseTrend.map((entry) => ({ date: dateKey(entry.date), expenses: finite(entry.expenses) ?? 0 })),
    netProfitTrend: netProfitTrend(local.profitTrend, expenseTrend, server?.wasteTrend),
    purchaseSalesComparison: [...comparisonDays.values()].sort((a, b) => a.date.localeCompare(b.date)),
    expensesUnavailable: false,
  };
};

/** Words for the net-profit chart when the expenses could not be had. */
export const NET_PROFIT_NEEDS_EXPENSES =
  "Needs the expenses from the server, which could not be read (offline, or no answer). Shown again once it can be.";
