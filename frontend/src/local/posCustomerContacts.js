/**
 * Walk-in customers the counter already knows, and the one rule a part-credit bill adds.
 *
 * Asked by the owner, 25 Dec 2026:
 *
 *   "jo b naam aur number walk in customer ka pos me bill banate wakt daalu - vo save hojaye.
 *    Taaki poora number baar baar nhi daalna pdhe. Mtlb fir aage k ek do number daalte hi.
 *    Vo suggestion niche option me aajaye"
 *
 * and, for the part-credit split: "us option k liye naam aur number save krwana zaruri he".
 *
 * Two sources, one list:
 *
 *   - **saved customer accounts** -- the `customers` the app already holds. Picking one of these
 *     selects the account, so the bill is that customer's and Accounts can receive against it;
 *   - **people billed at this counter before** -- the name and number typed on this computer's own
 *     bills. On a counter that has been offline all day these are the only ones there are, and
 *     without them the cashier retypes a number they typed an hour ago.
 *
 * A contact is keyed by its mobile number, because that is what the cashier types and what the
 * cloud matches a bill to. The same number typed twice with two spellings of the name is one
 * person, not two: the saved account's spelling wins, then the most recent bill's.
 *
 * Nothing here guesses. A row with no readable mobile number is not offered (there would be
 * nothing to fill in), and a query that matches nothing returns an empty list rather than the
 * whole book -- a list of everybody is not a suggestion.
 */

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/** Digits only: a number typed as "98765 43210" or "+91-98765-43210" is the same number. */
export const normalizeMobile = (value) => text(value).replace(/\D/g, "");

/** The numbers a bill may carry: the server refuses anything else (10 to 15 digits). */
export const isBillableMobile = (value) => /^\d{10,15}$/.test(normalizeMobile(value));

/** Not a person: the system walk-in account and the placeholder names that stand for it. */
const PLACEHOLDER_NAMES = new Set(["", "1", "walk-in customer", "walk in customer", "walkin customer", "walkincustomer", "customer"]);
export const isPlaceholderCustomerName = (value) => PLACEHOLDER_NAMES.has(text(value).toLowerCase());

const laterOf = (left, right) => {
  const a = text(left);
  const b = text(right);
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
};

/**
 * One list of contacts, newest first inside each source, saved accounts first.
 *
 * @param {object}  sources
 * @param {Array}   sources.accounts  saved customers (`customer_name`, `mobile_number`, `id`)
 * @param {Array}   sources.bills     bills billed here (`customer_name`, `customer_mobile`, a time)
 * @returns {Array<{ key, name, mobile, accountId, lastBilledAt, source }>}
 */
export const buildCustomerContacts = ({ accounts = [], bills = [] } = {}) => {
  const byMobile = new Map();

  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || account.system_account === true || account.active === false) continue;
    const mobile = normalizeMobile(account.mobile_number || account.mobile);
    if (!isBillableMobile(mobile)) continue;
    const name = text(account.customer_name || account.name);
    if (isPlaceholderCustomerName(name)) continue;
    byMobile.set(mobile, {
      key: mobile,
      name,
      mobile,
      accountId: text(account.id) || "",
      lastBilledAt: "",
      source: "ACCOUNT",
    });
  }

  for (const bill of Array.isArray(bills) ? bills : []) {
    if (!bill) continue;
    const mobile = normalizeMobile(bill.customer_mobile || bill.mobile);
    if (!isBillableMobile(mobile)) continue;
    const name = text(bill.customer_name || bill.name);
    if (isPlaceholderCustomerName(name)) continue;
    const billedAt = text(bill.bill_datetime || bill.last_billed_at || bill.bill_date || bill.created_at);
    const existing = byMobile.get(mobile);
    if (!existing) {
      byMobile.set(mobile, { key: mobile, name, mobile, accountId: "", lastBilledAt: billedAt, source: "BILL" });
      continue;
    }
    // A saved account keeps its own name and id; only the "last seen" is taken from the bills.
    existing.lastBilledAt = laterOf(existing.lastBilledAt, billedAt);
    if (existing.source === "BILL" && billedAt && billedAt >= existing.lastBilledAt) existing.name = name;
  }

  return [...byMobile.values()].sort((left, right) => {
    if (left.source !== right.source) return left.source === "ACCOUNT" ? -1 : 1;
    if (left.lastBilledAt !== right.lastBilledAt) return left.lastBilledAt > right.lastBilledAt ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
};

/**
 * The contacts to offer under the field for what has been typed so far.
 *
 * Digits match the number -- from its start first ("98" offers 98765…), then anywhere in it, so a
 * cashier who remembers the last four digits finds the person too. Letters match the name, from
 * its start first. One character is enough: the owner asked for "ek do number daalte hi".
 */
export const matchCustomerContacts = (contacts, query, { limit = 6 } = {}) => {
  const list = Array.isArray(contacts) ? contacts : [];
  const typed = text(query);
  if (typed === "" || limit <= 0) return [];
  const digits = normalizeMobile(typed);
  const letters = typed.toLowerCase();

  const scored = [];
  for (const contact of list) {
    if (!contact) continue;
    const name = text(contact.name).toLowerCase();
    let rank = null;
    if (digits) {
      if (contact.mobile.startsWith(digits)) rank = 0;
      else if (contact.mobile.includes(digits)) rank = 1;
    }
    // A typed name is matched even when the box also held digits (a name like "Ravi 2").
    if (rank === null && letters && /[a-z]/i.test(typed)) {
      if (name.startsWith(letters)) rank = 0;
      else if (name.includes(letters)) rank = 1;
    }
    if (rank === null) continue;
    scored.push({ contact, rank });
  }

  return scored
    .sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : 0))
    .slice(0, limit)
    .map((entry) => entry.contact);
};

export const PART_CREDIT_NAME_REQUIRED = "This bill leaves money on credit, so the customer's name is needed. Type the name, or choose a saved customer account.";
export const PART_CREDIT_MOBILE_REQUIRED = "This bill leaves money on credit, so the customer's mobile number is needed (10 to 15 digits). Without it the money is owed by nobody.";

/**
 * May a bill with `creditAmount` left on credit be saved for this customer?
 *
 * The owner's rule for the part-credit split: the name and the number are not optional, because
 * the unpaid part has to be owed by somebody the shop can find again. A saved customer account
 * already is that somebody, so it needs nothing typed.
 *
 * `field` names the box to fill, so a caller can point at it without repeating the whole sentence.
 *
 * @returns {{ ok: boolean, message: string, field: "" | "name" | "mobile" }}
 */
export const partCreditCustomerRequirement = ({ creditAmount = 0, customer = {} } = {}) => {
  const credit = Number(creditAmount);
  if (!Number.isFinite(credit) || credit <= 0) return { ok: true, message: "", field: "" };
  // A saved account that is the system walk-in is not a customer; it is the absence of one.
  if (text(customer?.account_id) && customer?.system_account !== true) return { ok: true, message: "", field: "" };
  if (isPlaceholderCustomerName(customer?.name)) return { ok: false, message: PART_CREDIT_NAME_REQUIRED, field: "name" };
  if (!isBillableMobile(customer?.mobile)) return { ok: false, message: PART_CREDIT_MOBILE_REQUIRED, field: "mobile" };
  return { ok: true, message: "", field: "" };
};
