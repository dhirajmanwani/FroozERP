/**
 * What a role may open and do, decided from the role's stored permission map.
 *
 * ## Why this exists
 *
 * Settings -> Role Permissions saves a map per role (`{ purchases: true, billing: false, ... }`).
 * The screens used to decide access from role *names* or from built-in defaults checked before the
 * stored map, so unticking a screen for a role changed nothing: `hasModuleAccess` returned true from
 * `defaultRolePermissions` first, and the payment screens asked "is this a Cashier?" instead of
 * "may this role take customer payments?".
 *
 * ## Rules this module keeps
 *
 * 1. **Owner is always allowed** — the server (`getPermissionUser`) does the same.
 * 2. **A stored key wins.** If the role's map defines the key, its value is the answer, true or
 *    false. Built-in defaults only answer a key the map does not define, exactly as the server's
 *    `storedPermission === undefined && roleMatches(defaultRoles)` does.
 * 3. **Nothing here is the security boundary.** The server refuses regardless; this decides what is
 *    drawn, so a person is not handed a button that can only fail.
 */

const roleKey = (role) => String(role ?? "").trim().toUpperCase();

export const isOwnerRole = (role) => roleKey(role) === "OWNER";

const defines = (permissions, key) => Boolean(
  permissions && typeof permissions === "object" && Object.prototype.hasOwnProperty.call(permissions, key),
);

/**
 * One permission key, mirroring the server's `getPermissionUser(userId, key, defaultRoles)`.
 * `defaultRoles` answers only when the stored map does not define the key.
 */
export const roleGrants = ({ role, permissions, key, defaultRoles = ["Owner", "Admin"] } = {}) => {
  if (isOwnerRole(role)) return true;
  if (defines(permissions, key)) return permissions[key] === true;
  return defaultRoles.some((candidate) => roleKey(candidate) === roleKey(role));
};

// Screens reached through more than one key. Accounts is the payments and master screen, so any
// of the money keys opens it; Pending Bills holds supplier bills (purchases) and customer credit
// (billing) side by side, so either half opens it.
const MULTI_KEY_VIEWS = Object.freeze({
  accounts: ["customer_payments", "supplier_payments", "supplier_accounts"],
  "pending-bills": ["billing", "purchases"],
  // Purchase Entry opens for a full purchase or, with `stock_arrival`, for a stock arrival only.
  purchase: ["purchases", "stock_arrival"],
});

// Screens whose reads the server allows the Owner and nobody else.
export const OWNER_ONLY_VIEWS = Object.freeze(["all-shops"]);

/**
 * Branches & Counters, by role.
 *
 * Most of the page is the Owner's: it reads /api/v3/admin/scope-management, refused with
 * ASSIGNMENT_ADMIN_REQUIRED for anyone else (backend/scopeManagement.js, `requireAssignmentOwner`).
 * Opened as an Admin it showed a 403 over a page of locked, empty boxes. But the Counter screen lock
 * on the same page is Owner *or* Admin (`PUT /settings/device-control`, `requireRateManager`), and an
 * Admin must be able to reset a forgotten exit code. So an Admin gets the page with that one
 * section and no scope read; the Owner gets everything; nobody else gets the page.
 */
export const BRANCHES_ADMIN_SECTIONS = Object.freeze(["branches/screen-lock"]);

export const branchesScreenPlan = (role) => {
  const owner = isOwnerRole(role);
  const admin = roleKey(role) === "ADMIN";
  return {
    open: owner || admin,
    readsScope: owner,
    showsSection: (sectionId) => owner || (admin && BRANCHES_ADMIN_SECTIONS.includes(sectionId)),
  };
};

// Screens a Cashier never opens, whatever the role map says (owner's rule, 18 Nov 2026: "cashier ko
// vo module nahi dikhna chahiye"). Pending Bills opened for a Cashier because its customer half
// reads on `billing`, which every Cashier holds for POS. A Cashier still takes a customer's money
// in Accounts when the role has Customer Payments.
export const CASHIER_HIDDEN_VIEWS = Object.freeze(["pending-bills"]);

export const isCashierRole = (role) => roleKey(role) === "CASHIER";

// Screens only an Owner or Admin opens, whatever a role's module permissions say: prices are theirs
// (the server's `requireRateManager`). Decided here so the sidebar, Ctrl K, the Alt shortcuts and
// `navigate` refuse alike: a role holding Discounts used to reach a blank Sale Rate Update on Alt+4.
export const RATE_MANAGER_VIEWS = Object.freeze(["sale-rates", "combos", "frooz-pack"]);

export const isRateManagerRole = (role) => ["OWNER", "ADMIN"].includes(roleKey(role));

// A screen whose key was split from an older one. Expenses opened on `reports` until the server began
// checking `expenses`; the startup migration copies `reports` into `expenses`, but a stored map it
// has not reached has no `expenses` key, and keeps the screen it had rather than losing it.
const LEGACY_VIEW_KEYS = Object.freeze({ expenses: "reports" });

/**
 * May this role open `view`. `defaultPermissions` is the role's built-in default
 * (`defaultRolePermissions[role]`), consulted only for keys the stored map leaves undefined.
 */
export const resolveModuleAccess = ({
  view,
  role,
  permissions = null,
  defaultPermissions = {},
  modulePermissionMap = {},
} = {}) => {
  if (OWNER_ONLY_VIEWS.includes(view)) return isOwnerRole(role);
  if (view === "branches") return branchesScreenPlan(role).open;
  if (isOwnerRole(role)) return true;
  if (RATE_MANAGER_VIEWS.includes(view) && !isRateManagerRole(role)) return false;
  if (CASHIER_HIDDEN_VIEWS.includes(view) && isCashierRole(role)) return false;
  if (view === "dashboard") {
    if (defines(permissions, "dashboard")) return permissions.dashboard === true;
    return roleKey(role) === "ADMIN";
  }
  const keys = MULTI_KEY_VIEWS[view] || (modulePermissionMap[view] ? [modulePermissionMap[view]] : []);
  const storedKeys = keys.filter((key) => defines(permissions, key));
  if (storedKeys.length > 0) return storedKeys.some((key) => permissions[key] === true);
  const legacyKey = LEGACY_VIEW_KEYS[view];
  if (legacyKey && defines(permissions, legacyKey)) return permissions[legacyKey] === true;
  const defaults = defaultPermissions || {};
  return Boolean(defaults.all || defaults[view]);
};

/** The four account authorities, as the server checks them (default roles Owner and Admin). */
export const resolveAccountPermissions = ({ role, permissions } = {}) => ({
  customerPayments: roleGrants({ role, permissions, key: "customer_payments" }),
  supplierPayments: roleGrants({ role, permissions, key: "supplier_payments" }),
  customerAccounts: roleGrants({ role, permissions, key: "customer_accounts" }),
  supplierAccounts: roleGrants({ role, permissions, key: "supplier_accounts" }),
});

/**
 * What Purchase Entry offers this person, mirroring the server's createPurchaseBillHandler.
 *
 *   * `arrivalOnly`: the role holds `stock_arrival` and not `purchases` (owner's rule, 18 Nov 2026:
 *     a Cashier alone at the counter may put new stock on sale, and nothing more). The entry type
 *     is fixed to "Stock arrived, bill to follow"; purchase rates, payment and totals are not shown.
 *   * `saleRateFromProduct`: the role is not Owner or Admin, so an arrival sells at the fruit's
 *     current sale rate. The server reads that rate from the product whatever is sent; the screen
 *     shows it read-only rather than offering a box whose value would be ignored.
 *
 * Owner and Admin always hold `purchases` on the server (getStaffPermissionUser), whatever the row
 * says. `stock_arrival` has no default role.
 */
export const purchaseEntryPlan = ({ role, permissions } = {}) => {
  const fullPurchases = isRateManagerRole(role) || roleGrants({ role, permissions, key: "purchases" });
  const stockArrival = roleGrants({ role, permissions, key: "stock_arrival", defaultRoles: [] });
  return {
    arrivalOnly: !fullPurchases && stockArrival,
    saleRateFromProduct: !isRateManagerRole(role),
  };
};

/** The refusal when a fruit has no sale rate for an arrival priced from the product. */
export const missingArrivalRateMessage = (productName) =>
  `${productName || "This fruit"} has no sale rate yet. Ask the Owner to set it in Sale Rate Update, then add it.`;

/**
 * Completing, editing or cancelling a pending purchase bill. The server allows Owner and Admin
 * only (`requireRateManager` on complete-bill, update and cancel), whatever the role map says.
 */
export const canManagePendingPurchaseBills = (role) => isRateManagerRole(role);

export const PENDING_BILL_MANAGER_NOTE = "Only the Owner or an Admin can complete, edit or cancel a supplier bill.";

/**
 * Account types this person may create or edit in Account Master. A customer account needs
 * `customer_accounts`; every other type needs `supplier_accounts` (server: the account's type
 * decides the key).
 */
export const accountMasterTypeOptions = (accountTypes = [], permissions = {}) => accountTypes.filter(([value]) => (
  value === "CUSTOMER" ? permissions.customerAccounts === true : permissions.supplierAccounts === true
));

/** The type a new account starts as: Customer when allowed, else the first type allowed. */
export const defaultAccountMasterType = (accountTypes = [], permissions = {}) => {
  const options = accountMasterTypeOptions(accountTypes, permissions);
  if (options.some(([value]) => value === "CUSTOMER")) return "CUSTOMER";
  if (options.some(([value]) => value === "SUPPLIER")) return "SUPPLIER";
  return options[0]?.[0] || "SUPPLIER";
};

/**
 * The Accounts screen's tabs and the one it opens on, from the account authorities
 * (`resolveAccountPermissions`), not from role names: a custom role given Supplier Accounts gets
 * Account Master, and a Purchase Manager whose Supplier Accounts box is unticked no longer gets a
 * Master tab with an empty Account Type list. Outstanding goes with Master, as it always did.
 */
export const accountTabsFor = (permissions = {}) => {
  const master = permissions?.customerAccounts === true || permissions?.supplierAccounts === true;
  return {
    tabs: [
      ...(master ? [["master", "Account Master"]] : []),
      ["ledger", "Ledger"],
      ["payments", "Payments"],
      ...(master ? [["outstanding", "Outstanding"]] : []),
    ],
    initial: master ? "master" : "payments",
  };
};

export const canEditAccountRow = (account, permissions = {}) => {
  if (!account || account.system_account === true) return false;
  return account.account_type === "CUSTOMER" ? permissions.customerAccounts === true : permissions.supplierAccounts === true;
};

/**
 * Whether to ask for Report Center's data at all. The report reads answer 403
 * REPORTS_PERMISSION_REQUIRED unless the caller is Owner or Admin or holds `reports`
 * (`denyWithoutReportsPermission` in backend/server.js). `loadReports` runs after every sale and on
 * opening POS, so a Cashier without Reports used to see "report request(s) failed" all day.
 *
 * A role map that has not loaded yet is not a "no": the request is made and the server decides.
 */
export const mayReadReports = ({ role, permissions } = {}) => {
  if (isOwnerRole(role) || roleKey(role) === "ADMIN") return true;
  if (!permissions || typeof permissions !== "object") return true;
  return permissions.reports === true;
};

/**
 * The payment action the Payments form should hold. The form's first value is taken when it opens,
 * and the role's permissions may load after that; a held action the role may not use is replaced by
 * the first one it may (receive from customers, else pay suppliers). `null` when it may use neither.
 */
/**
 * The one-press payment on an account's row: "Pay" a supplier who is owed, "Receive" from a
 * customer who owes. The Payments tab was the only way in, and the owner could not find it (18 Nov
 * 2026: "payment button kahi nhi dikh rha"). Null when nothing is owed or the role may not take
 * that payment. `amount` is the whole balance, to the paisa, for the form to start from.
 */
export const SUPPLIER_PAYMENT_ACCOUNT_TYPES = Object.freeze(["SUPPLIER", "TRANSPORT_VENDOR", "COMMISSION_AGENT"]);

export const accountPaymentShortcut = (account, permissions = {}) => {
  if (!account || account.active === false) return null;
  const owed = (value) => {
    const amount = Math.round(Number(value) * 100) / 100;
    return Number.isFinite(amount) && amount > 0.009 ? amount : 0;
  };
  if (account.account_type === "CUSTOMER") {
    const amount = owed(account.receivable_balance);
    if (!amount || permissions.customerPayments !== true) return null;
    return { action: "RECEIVE_CUSTOMER", label: "Receive", amount: amount.toFixed(2) };
  }
  if (SUPPLIER_PAYMENT_ACCOUNT_TYPES.includes(account.account_type)) {
    const amount = owed(account.payable_balance);
    if (!amount || permissions.supplierPayments !== true) return null;
    return { action: "PAY_SUPPLIER", label: "Pay", amount: amount.toFixed(2) };
  }
  return null;
};

export const allowedPaymentAction = (current, permissions = {}) => {
  const allowed = [
    ...(permissions.customerPayments === true ? ["RECEIVE_CUSTOMER"] : []),
    ...(permissions.supplierPayments === true ? ["PAY_SUPPLIER"] : []),
  ];
  if (allowed.includes(current)) return current;
  return allowed[0] || null;
};

/**
 * Completed supplier bills in Bills (owner's rule, 30 Nov 2026: "completed wala ... staff ko
 * dikhana ya na dikhana uska b option hona chahiye"). Owner always; Admin unless the Owner unticks
 * it; any other role only when ticked in Settings -> Role Permissions. Pending bills are unchanged.
 *
 * This decides what the Bills screen draws. The purchase list itself is read on `purchases`, and
 * Purchase History in Reports stays on `reports`.
 */
export const COMPLETED_BILLS_KEY = "completed_bills";

export const canSeeCompletedBills = ({ role, permissions } = {}) =>
  roleGrants({ role, permissions, key: COMPLETED_BILLS_KEY });

/**
 * A role's map as the permission matrix should show and save it. A key added after the role was
 * saved is missing from its stored map; the matrix drew that as unticked, and the next Save wrote
 * `false`, so an Admin would lose Completed bills just by saving an unrelated tick. Filled with the
 * same default the screens use.
 */
export const permissionMatrixDraft = (roleName, permissions = {}) => {
  const map = permissions && typeof permissions === "object" ? permissions : {};
  if (defines(map, COMPLETED_BILLS_KEY)) return map;
  return { ...map, [COMPLETED_BILLS_KEY]: canSeeCompletedBills({ role: roleName, permissions: map }) };
};
