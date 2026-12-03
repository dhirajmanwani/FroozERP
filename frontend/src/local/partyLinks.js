/**
 * One firm that is both our customer and our supplier, on the Accounts screen (owner's request,
 * 2 Dec 2026: "purchase aur supplier me account ek hi chalaye").
 *
 * The owner links one customer and one supplier as the same firm. The server keeps both accounts
 * as they are -- each with its own gross balance in every total -- and marks each linked row with
 * `party_link_id`, `party_account_key` (`PARTY-<id>`), `linked_account_key` (the other half) and
 * `party_net` (what they owe us less what we owe them). This module turns the list into what the
 * screen shows: a linked pair as one line ("We owe ₹X · They owe ₹Y · Balance ₹Z they owe us"),
 * the amount a set-off starts at, and which payment the line's Pay/Receive button takes.
 *
 * The server owns the rules (`backend/partyLinks.js`); the screen only proposes. An unknown
 * balance is said as unknown, never as ₹0.00.
 */
import { canonicalInventoryId, inventoryIdsEqual } from "./stockInventory.js";

/** The payment mode of both halves of a set-off. Never offered in a payment form. */
export const SET_OFF_PAYMENT_MODE = "SET_OFF";

const SUPPLIER_SIDE_TYPES = Object.freeze(["SUPPLIER", "TRANSPORT_VENDOR", "COMMISSION_AGENT"]);

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const finiteOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const defaultMoney = (value) => `₹${roundMoney(value).toFixed(2)}`;

const accountSource = (account) => {
  const source = String(account?.source || "").toUpperCase();
  if (source) return source;
  const key = String(account?.account_key || "");
  return key.includes("-") ? key.slice(0, key.indexOf("-")).toUpperCase() : "";
};

const isLinked = (account) => canonicalInventoryId(account?.party_link_id) !== "";

/** Is this payment row one half of a set-off? */
export const isSetOffPayment = (row) => String(row?.payment_mode || "").toUpperCase() === SET_OFF_PAYMENT_MODE
  || canonicalInventoryId(row?.set_off_ref) !== "";

/**
 * Where the pair stands: what we owe them, what they owe us, and the balance with its direction.
 * `direction` is THEY_OWE_US, WE_OWE_THEM, SETTLED or UNKNOWN (either side not known).
 */
export const partyBalance = ({ receivable, payable } = {}) => {
  const theyOwe = finiteOrNull(receivable);
  const weOwe = finiteOrNull(payable);
  if (theyOwe === null || weOwe === null) {
    return { theyOwe, weOwe, net: null, direction: "UNKNOWN" };
  }
  const net = roundMoney(theyOwe - weOwe);
  const direction = net > 0.004 ? "THEY_OWE_US" : net < -0.004 ? "WE_OWE_THEM" : "SETTLED";
  return { theyOwe: roundMoney(theyOwe), weOwe: roundMoney(weOwe), net, direction };
};

/** "₹300.00 they owe us" / "₹300.00 we owe them" / "Settled" / "Not known". */
export const partyBalanceWords = (net, { money = defaultMoney } = {}) => {
  const value = finiteOrNull(net);
  if (value === null) return "Not known";
  if (value > 0.004) return `${money(roundMoney(value))} they owe us`;
  if (value < -0.004) return `${money(roundMoney(-value))} we owe them`;
  return "Settled";
};

/**
 * Only which way the balance goes: "Balance ₹300.00 they owe us". The note under a party's name in
 * Account Master, where Receivable and Payable already stand in their own columns, so repeating
 * both amounts there only made the line long enough to spill out of its cell (owner, 3 Dec 2026).
 */
export const partyBalanceShort = ({ receivable, payable } = {}, { money = defaultMoney } = {}) => {
  const balance = partyBalance({ receivable, payable });
  if (balance.direction === "UNKNOWN") return "Balance not known. Press Refresh.";
  return balance.direction === "SETTLED" ? "Balance settled" : `Balance ${partyBalanceWords(balance.net, { money })}`;
};

/** The pair's one line: "We owe ₹X · They owe ₹Y · Balance ₹Z they owe us". */
export const partyBalanceLine = ({ receivable, payable } = {}, { money = defaultMoney } = {}) => {
  const balance = partyBalance({ receivable, payable });
  if (balance.direction === "UNKNOWN") return "Balance not known. Press Refresh.";
  return `We owe ${money(balance.weOwe)} · They owe ${money(balance.theyOwe)} · ${partyBalanceShort({ receivable, payable }, { money })}`;
};

/**
 * The most that can be set off: the smaller of what they owe us and what we owe them. An advance
 * on either side leaves nothing to settle. Null when either side is unknown.
 */
export const setOffLimit = ({ receivable, payable } = {}) => {
  const theyOwe = finiteOrNull(receivable);
  const weOwe = finiteOrNull(payable);
  if (theyOwe === null || weOwe === null) return null;
  return roundMoney(Math.max(0, Math.min(theyOwe, weOwe)));
};

/** What the set-off box starts at: the smaller side, as "600.00"; "" when there is nothing. */
export const defaultSetOffAmount = (balances = {}) => {
  const limit = setOffLimit(balances);
  return limit !== null && limit > 0 ? limit.toFixed(2) : "";
};

/** Why a set-off of `amount` would be refused, said before asking the server; null when it would not. */
export const setOffRefusal = (amount, balances = {}, { money = defaultMoney } = {}) => {
  const limit = setOffLimit(balances);
  if (limit === null) return "The balances are not known. Press Refresh and try again.";
  if (!(limit > 0)) return "Nothing to settle: one side owes nothing right now.";
  const value = finiteOrNull(amount);
  const rounded = value === null ? null : roundMoney(value);
  if (rounded === null || !(rounded > 0)) return "Enter the amount to settle.";
  if (rounded - limit > 0.005) return `At most ${money(limit)} can be settled: the smaller of what they owe us and what we owe them.`;
  return null;
};

/** The name the pair goes by, as the server names its ledger. */
export const partyDisplayName = ({ customer = {}, supplier = {} } = {}) => {
  const firm = String(supplier.firm_name || customer.firm_name || "").trim();
  if (firm) return firm;
  const customerName = String(customer.customer_name || customer.account_name || "").trim();
  const supplierName = String(supplier.supplier_name || supplier.account_name || "").trim();
  if (customerName && supplierName && customerName.toLowerCase() !== supplierName.toLowerCase()) {
    return `${customerName} / ${supplierName}`;
  }
  return customerName || supplierName || "Same firm";
};

/**
 * The account list with each linked pair as one entry, in the place the first of the two had.
 *
 *   { kind: "ACCOUNT", account }                      an account on its own
 *   { kind: "PARTY", account_key, party_link_id, account_name, customer, supplier,
 *     receivable, payable, net, direction, active }   a linked pair; both rows stay on it
 *
 * A row whose partner is not in the list (filtered out by a search, or not this company's) stays
 * an account on its own, so nothing is hidden.
 */
export const combinePartyRows = (accounts = []) => {
  const list = Array.isArray(accounts) ? accounts : [];
  const byLink = new Map();
  for (const account of list) {
    if (!isLinked(account)) continue;
    const key = canonicalInventoryId(account.party_link_id);
    const entry = byLink.get(key) || {};
    const source = accountSource(account);
    if (source === "CUSTOMER") entry.customer = account;
    if (source === "SUPPLIER") entry.supplier = account;
    byLink.set(key, entry);
  }
  const placed = new Set();
  const out = [];
  for (const account of list) {
    const key = isLinked(account) ? canonicalInventoryId(account.party_link_id) : "";
    const pair = key ? byLink.get(key) : null;
    if (!pair || !pair.customer || !pair.supplier
      || !inventoryIdsEqual(pair.customer.linked_account_key, pair.supplier.account_key)
      || !inventoryIdsEqual(pair.supplier.linked_account_key, pair.customer.account_key)) {
      out.push({ kind: "ACCOUNT", account });
      continue;
    }
    if (placed.has(key)) continue;
    placed.add(key);
    const receivable = finiteOrNull(pair.customer.receivable_balance);
    const payable = finiteOrNull(pair.supplier.payable_balance);
    const balance = partyBalance({ receivable, payable });
    out.push({
      kind: "PARTY",
      account_key: pair.customer.party_account_key || `PARTY-${key}`,
      party_link_id: pair.customer.party_link_id,
      account_name: partyDisplayName({ customer: pair.customer, supplier: pair.supplier }),
      customer: pair.customer,
      supplier: pair.supplier,
      receivable,
      payable,
      net: balance.net,
      direction: balance.direction,
      active: pair.customer.active !== false || pair.supplier.active !== false,
    });
  }
  return out;
};

/**
 * Pay or Receive on the pair's line, following the balance: they owe us -> Receive from the
 * customer side; we owe them -> Pay the supplier side; the amount is the balance. Null when
 * settled, unknown, or the role may not take that payment.
 */
export const partyPaymentShortcut = (pair, permissions = {}) => {
  if (!pair || pair.kind !== "PARTY") return null;
  const balance = partyBalance({ receivable: pair.receivable, payable: pair.payable });
  if (balance.direction === "THEY_OWE_US") {
    if (permissions.customerPayments !== true || pair.customer?.active === false) return null;
    return { action: "RECEIVE_CUSTOMER", label: "Receive", amount: balance.net.toFixed(2), account: pair.customer };
  }
  if (balance.direction === "WE_OWE_THEM") {
    if (permissions.supplierPayments !== true || pair.supplier?.active === false) return null;
    return { action: "PAY_SUPPLIER", label: "Pay", amount: roundMoney(-balance.net).toFixed(2), account: pair.supplier };
  }
  return null;
};

/** May this row be offered "Same firm as…"? A customer (not the Walk-in) or a supplier, not yet linked. */
export const canOfferPartyLink = (account) => {
  if (!account || isLinked(account) || account.system_account === true) return false;
  const source = accountSource(account);
  return source === "CUSTOMER" || (source === "SUPPLIER" && SUPPLIER_SIDE_TYPES.includes(account.account_type || "SUPPLIER"));
};

/** The other kind of account, not yet linked, for the "Same firm as…" picker. */
export const partyLinkCandidates = (account, accounts = []) => {
  if (!canOfferPartyLink(account)) return [];
  const wanted = accountSource(account) === "CUSTOMER" ? "SUPPLIER" : "CUSTOMER";
  return (Array.isArray(accounts) ? accounts : [])
    .filter((candidate) => accountSource(candidate) === wanted && canOfferPartyLink(candidate))
    .sort((left, right) => String(left.account_name || "").localeCompare(String(right.account_name || "")));
};

/** The body for POST /accounts/party-links from the row and the chosen partner. */
export const partyLinkRequest = (account, partner) => {
  const pair = [account, partner];
  const customer = pair.find((row) => accountSource(row) === "CUSTOMER");
  const supplier = pair.find((row) => accountSource(row) === "SUPPLIER");
  if (!customer || !supplier) return null;
  return {
    customer_id: canonicalInventoryId(customer.source_id ?? customer.id),
    supplier_id: canonicalInventoryId(supplier.source_id ?? supplier.id),
  };
};
