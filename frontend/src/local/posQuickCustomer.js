/**
 * Adding a customer account at the till.
 *
 * Owner, 28 Dec 2026: "credit sirf usi ko de sak rhe he jiska account me naam save he. Esa ho ki
 * apn usi time jaha walk in customer wala vaha pr ... add customer account kr ke sakte he" -- a
 * credit sale needed an account that only the back office could make, so the queue waited while
 * somebody opened Accounts. The till can make the account itself now.
 *
 * This module holds the judgement, so the rules can be tested without the screen: what a new
 * account needs, and when the till should offer the account that already exists instead of making
 * a second one for the same person.
 */

const text = (value) => String(value ?? "").trim();

/** Only digits, which is how a mobile number is stored and compared. */
export const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");

/** The names that mean "nobody in particular", and so can never name an account. */
const PLACEHOLDER_NAMES = new Set([
  "", "1", "walk-in", "walk in", "walkin", "walk-in customer", "walk in customer", "walkin customer",
  "walkincustomer", "customer", "cash", "cash customer",
]);

export const isPlaceholderCustomerName = (value) => PLACEHOLDER_NAMES.has(text(value).toLowerCase());

/** A blank new-customer form, seeded from whatever the cashier already typed on the bill. */
export const quickCustomerDraft = ({ name = "", mobile = "" } = {}) => ({
  name: isPlaceholderCustomerName(name) ? "" : text(name),
  mobile: digitsOnly(mobile),
  address: "",
});

/**
 * The account this number already belongs to, or null. The till matches on the number alone: it is
 * what the cashier types and what is unique about a person, and it is the same rule the server
 * uses, so the two can never disagree about whether an account is new.
 */
export const findCustomerByMobile = (customers, mobile) => {
  const wanted = digitsOnly(mobile);
  if (wanted.length < 10) return null;
  const rows = Array.isArray(customers) ? customers : [];
  return rows.find((row) => digitsOnly(row?.mobile_number ?? row?.mobile) === wanted) || null;
};

export const QUICK_CUSTOMER_NAME_REQUIRED = "Type the customer's name. An account cannot be opened for \u201cWalk-in Customer\u201d.";
export const QUICK_CUSTOMER_MOBILE_REQUIRED = "Type the customer's mobile number (10 to 15 digits). It is how the account is found again.";

/**
 * May this account be saved?
 *
 * A number that is already somebody's is not an error: the till says whose, and the cashier picks
 * that account rather than opening a second one for the same person. Two accounts for one number
 * would split that person's udhaar across both, and only one of them would ever be chased.
 *
 * @returns {{ ok: boolean, message: string, field: "" | "name" | "mobile", existing: object | null }}
 */
export const validateQuickCustomer = ({ draft = {}, customers = [] } = {}) => {
  const name = text(draft.name);
  const mobile = digitsOnly(draft.mobile);
  if (isPlaceholderCustomerName(name)) {
    return { ok: false, message: QUICK_CUSTOMER_NAME_REQUIRED, field: "name", existing: null };
  }
  if (!/^\d{10,15}$/.test(mobile)) {
    return { ok: false, message: QUICK_CUSTOMER_MOBILE_REQUIRED, field: "mobile", existing: null };
  }
  const existing = findCustomerByMobile(customers, mobile);
  if (existing) {
    return {
      ok: false,
      field: "mobile",
      existing,
      message: `${existing.customer_name || "A customer"} already has this number. Use that account instead of opening a second one.`,
    };
  }
  return { ok: true, message: "", field: "", existing: null };
};

/** What the till sends to `POST /pos/customers`. Nothing about money: an account opened here starts at zero. */
export const quickCustomerPayload = (draft = {}) => ({
  customer_name: text(draft.name).slice(0, 160),
  mobile_number: digitsOnly(draft.mobile),
  address: text(draft.address).slice(0, 240) || null,
});

/**
 * The customer row the bill should carry once the account is open. The till keeps using the shape
 * the rest of POS already reads, so nothing downstream has to know where the account came from.
 */
export const customerFromQuickAccount = (account = {}) => ({
  account_id: String(account.id ?? ""),
  name: account.customer_name || "",
  mobile: digitsOnly(account.mobile_number),
});
