/**
 * Money moving between the cash drawer and the bank.
 *
 * 22 Dec 2026, Dhiraj: "bank entry ka kuch dikh nhi rha option. Ab smjh cash agar bank me jama
 * kraya..." The route and the ledger posting have been there since the books went in -- cash to
 * bank debits BANK and credits CASH_IN_HAND -- but **no screen ever called it**, so the one money
 * movement every shop makes weekly could not be recorded at all.
 *
 * Two decisions worth knowing:
 *
 * - **It is one entry with a direction, not two.** No money enters or leaves the business when a
 *   deposit is made; it only changes pocket. Recording it as a receipt and a payment would double
 *   the day's money in and money out.
 * - **The refusals here are the server's refusals.** The screen says them early so a button is not
 *   offered for something that will be turned down; the server still decides.
 */

export const CONTRA_TYPES = Object.freeze([
  { value: "CASH_TO_BANK", label: "Cash deposited in bank", short: "To bank" },
  { value: "BANK_TO_CASH", label: "Cash taken out of bank", short: "To cash" },
]);

const BY_VALUE = new Map(CONTRA_TYPES.map((type) => [type.value, type]));

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** A number, or null when there isn't one. `Number("")` is 0, and an empty box is not zero. */
const finite = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** What is wrong with the entry being typed, or `null`. */
export const contraDraftRefusal = (draft = {}) => {
  if (!BY_VALUE.has(String(draft.contra_type || "").toUpperCase())) {
    return { message: "Say whether the cash went into the bank or came out of it.", field: "contra-type" };
  }
  const amount = finite(draft.amount);
  if (amount === null || amount <= 0) {
    return { message: "Enter how much moved.", field: "contra-amount" };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(draft.contra_date || ""))) {
    return { message: "Choose the date it moved.", field: "contra-date" };
  }
  return null;
};

/** The label for a direction, for a row or a tile. */
export const contraTypeLabel = (value) => BY_VALUE.get(String(value || "").toUpperCase())?.label || String(value || "");

/** The saved entries, shaped for the table. Newest first, as the server sends them. */
export const contraRows = (entries = []) => (Array.isArray(entries) ? entries : []).map((entry) => ({
  id: entry.id,
  date: String(entry.contra_date || "").slice(0, 10),
  type: String(entry.contra_type || "").toUpperCase(),
  label: contraTypeLabel(entry.contra_type),
  toBank: String(entry.contra_type || "").toUpperCase() === "CASH_TO_BANK",
  amount: round2(Number(entry.amount || 0)),
  bankAccount: entry.bank_account || "Bank",
  reference: entry.reference_number || "",
  remarks: entry.remarks || "",
}));

/**
 * What the listed entries come to. A failed load has no totals at all -- `null`, so the screen
 * says it could not read them rather than showing ₹0.00 moved.
 */
export const contraTotals = (entries, { failed = false } = {}) => {
  if (failed || !Array.isArray(entries)) return null;
  const rows = contraRows(entries);
  const sum = (only) => round2(rows.filter(only).reduce((total, row) => total + row.amount, 0));
  const toBank = sum((row) => row.toBank);
  const toCash = sum((row) => !row.toBank);
  return { toBank, toCash, net: round2(toBank - toCash), count: rows.length };
};

/** What the save will send. The server fills in anything left out. */
export const contraSavePayload = (draft = {}) => ({
  contra_date: String(draft.contra_date || "").slice(0, 10),
  contra_type: String(draft.contra_type || "").toUpperCase(),
  amount: round2(Number(draft.amount || 0)),
  bank_account: String(draft.bank_account || "").trim() || "Bank",
  reference_number: String(draft.reference_number || "").trim(),
  remarks: String(draft.remarks || "").trim(),
});
