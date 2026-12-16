const {
  calculateOverdueDays,
  classifyDueStatus,
  classifyCustomerRisk,
  forecastStockRunout,
  buildReminderDedupKey,
  assertGroundedAnswer,
} = require("./aiBusinessAssistantRules");
const { describeOllamaFallback, phraseWithOllama } = require("./frostOllama");
const { ANSWER_FORMAT_VERSION, buildDeterministicAnswer } = require("./frostAnswer");
const { detectReminderDueDate, detectSmallTalk, detectSpokenRange, reminderTitleFrom } = require("./frostLanguage");
const { CUSTOMER_CREDIT_REFUND_TYPES_SQL } = require("./saleReturns");
const { CONTACT_STATUS, normalizeReminderDueAt, prepareCustomerDueReminder, reminderDueAtWallClock } = require("./frostReminders");
const { matchProductsInQuestion } = require("./frostProductMatch");
const {
  buildCustomerLedger,
  buildDuesAnswer,
  buildPaymentsDue,
  buildSupplierLedger,
  linkReminderDraft,
  oldestUnpaidPurchaseDates,
  resolvePaymentsDueDate,
  shortDay,
} = require("./frostAccounts");
const {
  DEFAULT_FROST_SETTINGS,
  FROST_ASSISTANT_NAME,
  FrostServiceLayer,
  classifyBusinessIntent,
} = require("./frostCore");
const {
  containsSensitiveMemory,
  normalizeMemoryType,
  stockOutPrediction,
  salesRangePrediction,
  grossMarginPercent,
  wasteAdjustedMargin,
  dedupeAlertKey,
  dynamicPriceRecommendation,
  purchasePlannerRecommendation,
  wastePreventionScore,
  customerIntelligenceSegment,
  supplierIntelligenceScore,
  businessHealthScore,
} = require("./frostIntelligence");

const DEFAULT_THRESHOLDS = {
  dueSoonDays: 3,
  seriousOverdueDays: 21,
  criticalOverdueDays: 45,
  criticalOutstandingAmount: 100000,
  highOutstandingAmount: 50000,
  lowStockDays: 7,
  slowMovingDays: 30,
  lotAgingDays: 20,
  purchaseBillPendingDays: 3,
  rebateDeadlineDays: 2,
  lowMarginPercent: 8,
  highDiscountPercent: 10,
  highValueBillAmount: 25000,
  expenseSpikeMultiplier: 2,
};

const SUGGESTED_QUESTIONS = [
  "What needs my attention today?",
  "Which customer payments are overdue?",
  "What supplier bills are pending?",
  "Which items are low in stock?",
  "Which stock lots are aging or likely to expire?",
  "What was today's sales and gross profit?",
  "Which items generated the most profit this month?",
  "Where did I lose money this month?",
  "Which customers have become inactive?",
  "What should I purchase tomorrow?",
  "What is my current cash, bank, receivable and payable position?",
  "Which sale rates may need revision?",
];

const cleanText = (value) => (typeof value === "string" ? value.trim() : "");
const parsePositiveInteger = (value) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

/** The widest `ai_conversations.session_id` the column can hold. Kept beside the check that uses it. */
const CHAT_SESSION_ID_MAX_LENGTH = 80;

/**
 * The chat a question belongs to, or nothing.
 *
 * The client mints this id and sends it back with every follow-up, so it is caller-supplied text
 * and is treated as such: a string, trimmed, and no longer than the column. Anything else becomes
 * `null`.
 *
 * It returns `null` rather than refusing the request, which is the opposite of the rule
 * `requireBranchScope` follows two functions below, and deliberately so. That one guards *which
 * shop's books are read*, where an absent value widening to "all of them" is a disclosure. This one
 * only decides which heading a question is filed under. A 400 here would lose an answer the owner
 * asked for and already waited on, over a grouping label -- so a malformed id costs the chat
 * grouping for that one question and nothing else. The question, the answer and the audit row are
 * written either way.
 *
 * The length cap is not cosmetic: Postgres refuses an over-length `VARCHAR(80)` outright, so
 * without the cap a long id turns the whole `auditQuestion` write -- conversation, messages, fact
 * snapshots and audit row -- into a 500 after the books have already been read.
 */
const normalizeChatSessionId = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > CHAT_SESSION_ID_MAX_LENGTH) return null;
  return trimmed;
};
/**
 * The branch whose data a FROST answer may be built from.
 *
 * A-7. Every fact query below used to run with no tenancy predicate at all, so FROST answered a
 * Cashier's question about "our sales" with every branch's sales added together, and did it in
 * prose that reads exactly like a correct answer. An ERP assistant stating a number it has no
 * business seeing is the failure this stage exists to stop.
 *
 * It **throws** rather than defaulting. The audit's own summary of this bug class is that an absent
 * scope was rendering as "all scopes" -- the inverse of the rule `CLAUDE.md` already states about
 * errors never rendering as zero. A fact function reached without a branch is a programming error,
 * and the loud version of it costs one 500; the quiet version costs a cross-branch disclosure that
 * leaves no trace.
 */
const requireBranchScope = (branchId) => {
  const parsed = parsePositiveInteger(branchId);
  if (!parsed) throw new Error("FROST_BRANCH_SCOPE_REQUIRED: a verified branch is required to read business facts");
  return parsed;
};

const toNumber = (value) => Number(value || 0);
const roundCurrency = (value) => Number(toNumber(value).toFixed(2));
const clampNumber = (value, min = 0, max = 100) => Math.max(min, Math.min(max, Number(value || 0)));
const toDateKey = (value = new Date()) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  return date.toISOString().slice(0, 10);
};
const addDays = (date, days) => {
  const next = new Date(`${toDateKey(date)}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return toDateKey(next);
};

const getRange = (query = {}) => {
  const today = toDateKey(new Date());
  const range = String(query.range || "today").toLowerCase();
  if (query.date_from && query.date_to) {
    return { dateFrom: toDateKey(query.date_from), dateTo: toDateKey(query.date_to), label: `${toDateKey(query.date_from)} to ${toDateKey(query.date_to)}` };
  }
  if (range === "yesterday") {
    const yesterday = addDays(today, -1);
    return { dateFrom: yesterday, dateTo: yesterday, label: "Yesterday" };
  }
  if (range === "last_7_days" || range === "7") return { dateFrom: addDays(today, -6), dateTo: today, label: "Last 7 Days" };
  if (range === "this_month" || range === "month") return { dateFrom: today.slice(0, 8) + "01", dateTo: today, label: "This Month" };
  // The three below were missing while `detectSpokenRange` already understood the words for them, so
  // "which product was in high demand this year" was answered with today's figures under a source
  // line reading "- Today". The question named a period, this function did not know the key, and the
  // default at the bottom quietly answered about a different span of time. `frostLanguage.test.js`
  // now walks `SPOKEN_RANGE_KEYS` against this function so the two lists cannot drift apart again.
  if (range === "last_month") {
    const firstOfThisMonth = `${today.slice(0, 8)}01`;
    const lastOfLastMonth = addDays(firstOfThisMonth, -1);
    return { dateFrom: `${lastOfLastMonth.slice(0, 8)}01`, dateTo: lastOfLastMonth, label: "Last Month" };
  }
  if (range === "this_year") return { dateFrom: `${today.slice(0, 4)}-01-01`, dateTo: today, label: "This Year" };
  if (range === "last_year") {
    const lastYear = String(Number(today.slice(0, 4)) - 1);
    return { dateFrom: `${lastYear}-01-01`, dateTo: `${lastYear}-12-31`, label: "Last Year" };
  }
  return { dateFrom: today, dateTo: today, label: "Today" };
};

/**
 * "kal kitna bika" names its own period, and answering it with whatever the period dropdown happens
 * to be set to answers a different question. A period spoken in the question therefore wins over
 * the dropdown -- except when the owner typed explicit from/to dates, which are a deliberate choice
 * he made on screen and outrank a word. The chosen period always leads the answer, so a question
 * that moved the period never does so silently.
 */
const rangeQueryFor = (question, body = {}) => {
  if (body.date_from && body.date_to) return body;
  const spoken = detectSpokenRange(question);
  return spoken ? { ...body, range: spoken } : body;
};

const maskPhone = (value) => {
  const text = cleanText(value);
  if (text.length < 4) return "";
  return `${"*".repeat(Math.max(0, text.length - 4))}${text.slice(-4)}`;
};

const severityFromRisk = (risk) => {
  if (risk === "CRITICAL" || risk === "CRITICAL_OUTSTANDING") return "CRITICAL";
  if (risk === "HIGH" || risk === "SERIOUSLY_OVERDUE") return "HIGH";
  if (risk === "ATTENTION" || risk === "OVERDUE" || risk === "DUE_TODAY") return "ATTENTION";
  return "INFO";
};

const normalizeRoleName = (value) => String(value || "").trim().toUpperCase().replace(/\s+/g, "_");
const isOwnerIdentity = (identity = {}) => identity.is_owner === true || normalizeRoleName(identity.role) === "OWNER";
const buildFrostPolicy = (identity = {}, actionClass = "READ_ONLY") => {
  const authenticated = identity.authenticated === true;
  if (!authenticated) {
    return {
      allowed: false,
      actionClass,
      approvalRequired: false,
      reason: "Authentication is required.",
      errorCode: "AUTHENTICATION_REQUIRED",
    };
  }
  if (actionClass === "READ_ONLY") {
    return { allowed: true, actionClass, approvalRequired: false, reason: "Read-only business information." };
  }
  if (actionClass === "SAFE_PERSONAL_WRITE") {
    return { allowed: true, actionClass, approvalRequired: false, reason: "Safe personal FROST action." };
  }
  if (actionClass === "BUSINESS_WRITE") {
    return {
      allowed: true,
      actionClass,
      approvalRequired: true,
      reason: "Business data changes require a structured confirmation before execution.",
    };
  }
  return {
    allowed: isOwnerIdentity(identity),
    actionClass,
    approvalRequired: true,
    reason: "High-risk actions require authenticated Owner confirmation.",
    errorCode: isOwnerIdentity(identity) ? null : "OWNER_CONFIRMATION_REQUIRED",
  };
};

// FROST is the owner's assistant and nobody else's. Asked for in as many words: "it should be
// available just for me ... it works like my assistant."
//
// This is the *fallback* only -- `getPermissionUser` consults it just when a role's stored
// `ai_assistant_view` is undefined. A role that has been granted the permission explicitly from the
// role-permissions screen still gets in, which is the supported way to widen this later. What it
// stops is a role quietly inheriting FROST because a route's own list happened to name it.
//
// Every FROST route used to carry its own list, several of them naming Cashier, and those lists
// read like a restriction while granting nothing and blocking nothing: the roles were seeded
// `ai_assistant_view: true`, so `storedPermission === true` short-circuited the list entirely
// (`server.js`, `getPermissionUser`). One list, and it means what it says.
const FROST_DEFAULT_ROLES = ["Owner"];

const requireAiPermission = async ({ req, res, getPermissionUser, getCanonicalIdentity, permission, fallbackRoles = FROST_DEFAULT_ROLES, actionClass = "READ_ONLY" }) => {
  // A-4: the caller is whoever the signed session says, and nothing else.
  //
  // This read used to be `req.query.user_id || req.body?.user_id || req.headers["x-user-id"]`,
  // which is the *opposite* precedence to the one `submittedIdentityFrom` uses when it checks a
  // request against its token (header first). A signed-in Cashier could therefore send
  // `x-user-id: <own id>` — satisfying the substitution check — alongside `?user_id: <owner id>`,
  // and every one of these 42 routes would run with Owner authority. The substitution check is not
  // a substitute for reading the verified claim.
  const userId = req?.auth?.userId;
  if (!userId) {
    // Unreachable behind the default-deny gate, and deliberately not a fallback to a request field:
    // if this ever runs unauthenticated it must refuse rather than resurrect the hole above.
    res.status(401).json({
      code: "FROST_SESSION_REQUIRED",
      message: "An authenticated session is required for FROST features",
      action_class: actionClass,
    });
    return null;
  }
  const user = await getPermissionUser(userId, permission, fallbackRoles);
  if (!user) {
    res.status(403).json({
      code: "FROST_PERMISSION_DENIED",
      message: "You do not have permission to use this FROST feature",
      action_class: actionClass,
    });
    return null;
  }
  const identity = getCanonicalIdentity
    // The header only. This read was `req.body?.session_id || req.headers["x-session-id"]`, and
    // `session_id` in the body now means the *chat* a question belongs to (see
    // `normalizeChatSessionId`). This argument is the sign-in session's label -- it travels to
    // `/api/auth/me` as `x-session-id` and comes back as `identity.session_id` -- so leaving the
    // body read in place would have made the chat id impersonate the session label the first time
    // the panel sent one, and misreported it to whoever was next debugging a session problem.
    // Nothing is lost: no caller sends the sign-in session in a FROST body, and neither value
    // authenticates anything -- `req.auth` is the only identity, and it comes from the verified token.
    ? await getCanonicalIdentity({ userId: user.id, sessionId: req.headers["x-session-id"] || "" })
    : {
        user_id: user.id,
        username: user.username || "",
        role: normalizeRoleName(user.role_name),
        is_owner: normalizeRoleName(user.role_name) === "OWNER",
        // The verified claim, not the permission row with a `|| 1` fallback. Nothing scopes a query
        // from this object -- every fact query binds `req.auth.branchId` directly -- but it is
        // reported to the client as "identity", and an identity that says branch 1 because a column
        // was null is a misleading thing to hand anyone who is debugging a branch problem.
        branch_id: parsePositiveInteger(req?.auth?.branchId) || null,
        permissions: user.permissions || {},
        authenticated: true,
        session_id: `local-user-${user.id}`,
      };
  const policy = buildFrostPolicy(identity, actionClass);
  if (!policy.allowed) {
    res.status(policy.errorCode === "AUTHENTICATION_REQUIRED" ? 401 : 403).json({
      code: policy.errorCode || "FROST_ACTION_NOT_ALLOWED",
      message: policy.reason,
      identity,
      policy,
    });
    return null;
  }
  return { ...user, identity, frostPolicy: policy };
};

// `ai_assistant_view` only buys you the door. What is behind it is decided per question, because
// the same endpoint answers "what is low on stock" and "what was today's gross profit" and those
// are not the same disclosure.
//
// This lived inline in `POST /api/ai/query` and was simply absent from `POST /api/ai/query/stream`,
// which meant a Cashier could ask the streaming route for SALES_FINANCE and receive the whole fact
// bundle -- sales, gross profit, expenses, collections -- that the non-streaming route refuses
// them. Two copies of a security rule is one copy too many, so there is now one.
const FINANCIAL_INTENTS = ["SALES_FINANCE", "CASH_DRAWER", "SUPPLIER_MARGIN", "PROFIT_RANKING", "LOSS_REVIEW", "SALE_RATE_REVIEW"];
const INVENTORY_INTENTS = ["INVENTORY", "INVENTORY_EXPIRY", "PURCHASE_PLANNING", "STOCK_SOLD"];

const enforceIntentPermission = async ({ classification, user, getPermissionUser, res }) => {
  if (FINANCIAL_INTENTS.includes(classification)) {
    const allowed = await getPermissionUser(user.id, "ai_financial_insights", FROST_DEFAULT_ROLES);
    if (!allowed) {
      res.status(403).json({ code: "FROST_FINANCIAL_INSIGHTS_DENIED", message: "Financial FROST answers are available to the Owner" });
      return false;
    }
  }
  if (INVENTORY_INTENTS.includes(classification)) {
    const allowed = await getPermissionUser(user.id, "ai_inventory_insights", FROST_DEFAULT_ROLES);
    if (!allowed) {
      res.status(403).json({ code: "FROST_INVENTORY_INSIGHTS_DENIED", message: "Inventory FROST answers are not enabled for this role" });
      return false;
    }
  }
  return true;
};

const getAiSettings = async (pool, frost = new FrostServiceLayer({ pool })) => {
  const result = await pool.query("SELECT * FROM ai_settings WHERE id = 1");
  const row = result.rows[0] || {};
  const frostSettings = await frost.getSettings();
  return {
    ...row,
    thresholds: { ...DEFAULT_THRESHOLDS, ...(row.thresholds || {}) },
    frost: { ...DEFAULT_FROST_SETTINGS, ...(row.frost_settings || {}), assistantName: FROST_ASSISTANT_NAME },
    provider: frostSettings.provider,
    providers: frostSettings.providers,
    engines: frostSettings.engines,
    cache: frostSettings.cache,
  };
};

const buildFact = (type, sourceModule, periodLabel, rows, summary = {}) => ({
  type,
  sourceModule,
  periodLabel,
  rows,
  summary,
  metadata: {
    source_module: sourceModule,
    period: periodLabel,
    record_count: Array.isArray(rows) ? rows.length : 0,
    last_refreshed_at: new Date().toISOString(),
  },
});

/**
 * How many rows of an outstanding list go into a fact.
 *
 * Facts are what the model is shown, so the list is cut for it. The *totals* are not: they are
 * summed over every account before the cut. A `LIMIT 50` in the query used to cut both, so the
 * dues panel, the briefing card and "kitna baaki hai" all reported the top fifty debtors' total as
 * the shop's total -- and the overdue alert for the fifty-first debtor was never raised.
 */
const FACT_ROW_LIMIT = 50;

/**
 * Which customer a bill belongs to, as `matched.customer_id`: its customer id, else its mobile,
 * else the walk-in system account, else an exact name. Needs the bill aliased `s`.
 *
 * A **verbatim copy** of `SALE_CUSTOMER_MATCH_LATERAL_SQL` in `server.js`, which this module cannot
 * import (server.js requires this file, not the other way round). FROST matched bills by
 * `customer_id` alone, so a credit bill rung up against a mobile number or a name was owed to
 * nobody in FROST and to the right customer in Accounts. `aiBusinessAssistantRules.test.js` pins
 * the two copies to identical text, so they cannot drift apart quietly.
 */
const SALE_CUSTOMER_MATCH_LATERAL_SQL = `JOIN LATERAL (
        SELECT c.id AS customer_id
        FROM customers c
        WHERE
          s.customer_id = c.id
          OR (s.customer_id IS NULL AND s.customer_mobile IS NOT NULL AND c.mobile_number = s.customer_mobile)
          OR (
            s.customer_id IS NULL
            AND c.system_account = TRUE
            AND (
              s.customer_name IS NULL
              OR LOWER(COALESCE(s.customer_name, '')) LIKE '%walk-in%'
            )
          )
          OR (
            s.customer_id IS NULL
            AND c.system_account IS DISTINCT FROM TRUE
            AND s.customer_mobile IS NULL
            AND s.customer_name IS NOT NULL
            AND LOWER(c.customer_name) = LOWER(s.customer_name)
          )
        ORDER BY CASE WHEN s.customer_id = c.id THEN 0 WHEN c.mobile_number = s.customer_mobile THEN 1 ELSE 2 END, c.id
        LIMIT 1
      ) matched ON TRUE`;

/**
 * The server's branch-scope rules for customer and supplier balances, copied from
 * `getCustomerSummaryRows` / `getSupplierSummaryRows` with `$1` the branch. Copies for the same
 * reason as the lateral match above; `frostAccounts.test.js` pins them to the server's text.
 *
 * - Only this company's accounts, or ones with no company recorded. Without it another company's
 *   suppliers appeared in FROST's payables and in its name matching.
 * - A customer's opening balance belongs to the company, not a shop: counted in branch scope only
 *   when the branch's company has exactly one active branch, else 0.
 */
const BRANCH_COMPANY_SQL = "(SELECT company_id FROM branches WHERE id = $1)";
const branchCompanyAccountFilter = (alias) => `(${alias}.company_id IS NULL OR ${alias}.company_id = ${BRANCH_COMPANY_SQL})`;
const BRANCH_SCOPE_CUSTOMER_OPENING_BALANCE_SQL = `CASE WHEN (
        SELECT COUNT(*) FROM branches ob
        WHERE ob.active IS DISTINCT FROM FALSE
          AND ob.company_id IS NOT DISTINCT FROM (SELECT company_id FROM branches WHERE id = $1)
      ) = 1 THEN COALESCE(c.opening_balance, 0) ELSE 0 END`;

/**
 * Every customer's receivable at this branch, at the grain FIFO needs: one row per bill that still
 * has money on it, and one row per customer for what has been paid or credited since.
 *
 * The formula is `getCustomerSummaryRows` in `server.js`, in its branch scope, so FROST and the
 * Accounts screens give one answer to "kitna baaki hai":
 *
 * - **every** non-cancelled bill counts, not only `payment_mode = 'CREDIT'` ones -- a cash bill
 *   that was part-paid at the counter is owed too. What is owed on a bill is its total less what
 *   was paid against it at the counter (`amount_due`);
 * - a `sale_payments` line with `payment_mode = 'CREDIT'` is the unpaid part of the bill, written by
 *   sale edits, and is never counted as money received;
 * - payments are `customer_payments` not cancelled; credit-note and future-adjustment returns
 *   credit the customer, matched through the bill exactly as the bill is matched;
 * - bills are matched to customers by `SALE_CUSTOMER_MATCH_LATERAL_SQL`, not by `customer_id` alone;
 * - the customer's `opening_balance` is counted by the server's branch-scope rule,
 *   `BRANCH_SCOPE_CUSTOMER_OPENING_BALANCE_SQL`: only when the branch's company has exactly one
 *   active branch (the shop is the company); with several it would be added at every shop, so it
 *   is 0. Receipts are subtracted either way. FIFO pays the opening balance off first;
 * - only this company's customers, or ones with no company recorded, as the server filters them.
 *
 * A bill whose `amount_due` is exactly zero -- paid in full at the counter -- is left out of the
 * read: it cannot move a balance, and it is most of the shop's bills.
 */
const getCustomerReceivableInputs = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const bills = await pool.query(`
    SELECT
      s.id,
      matched.customer_id,
      c.customer_name,
      c.mobile_number,
      s.sale_date,
      s.due_date,
      s.total_amount,
      s.total_amount - COALESCE(pay.total_paid, 0) AS amount_due
    FROM sales s
    ${SALE_CUSTOMER_MATCH_LATERAL_SQL}
    JOIN customers c ON c.id = matched.customer_id
    LEFT JOIN (
      SELECT sale_id, SUM(amount) AS total_paid
      FROM sale_payments
      WHERE payment_mode IS DISTINCT FROM 'CREDIT'
      GROUP BY sale_id
    ) pay ON pay.sale_id = s.id
    WHERE s.branch_id = $1
      AND ${branchCompanyAccountFilter("c")}
      AND s.sale_status <> 'CANCELLED'
      AND s.total_amount - COALESCE(pay.total_paid, 0) <> 0
    ORDER BY s.sale_date, s.id
  `, [branch]);
  const credits = await pool.query(`
    WITH customer_paid AS (
      SELECT customer_id, SUM(payment_amount) AS paid_amount, MAX(payment_date) AS last_payment_date
      FROM customer_payments
      WHERE cancelled = FALSE
        AND branch_id = $1
      GROUP BY customer_id
    ),
    return_credit AS (
      SELECT matched.customer_id, SUM(sr.total_return_amount) AS returned_amount
      FROM sale_returns sr
      JOIN sales s ON s.id = sr.sale_id
      ${SALE_CUSTOMER_MATCH_LATERAL_SQL}
      WHERE s.branch_id = $1
        AND sr.refund_type IN ${CUSTOMER_CREDIT_REFUND_TYPES_SQL}
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND COALESCE(sr.return_status, 'ACTIVE') <> 'CANCELLED'
      GROUP BY matched.customer_id
    )
    SELECT
      c.id AS customer_id,
      c.customer_name,
      c.mobile_number,
      ${BRANCH_SCOPE_CUSTOMER_OPENING_BALANCE_SQL} AS opening_balance,
      COALESCE(cp.paid_amount, 0) AS paid_amount,
      COALESCE(rc.returned_amount, 0) AS returned_amount,
      cp.last_payment_date
    FROM customers c
    LEFT JOIN customer_paid cp ON cp.customer_id = c.id
    LEFT JOIN return_credit rc ON rc.customer_id = c.id
    WHERE ${branchCompanyAccountFilter("c")}
      AND (
        cp.customer_id IS NOT NULL
        OR rc.customer_id IS NOT NULL
        OR ${BRANCH_SCOPE_CUSTOMER_OPENING_BALANCE_SQL} <> 0
      )
  `, [branch]);
  return { customers: credits.rows, customerBills: bills.rows };
};

/**
 * Every customer who owes this branch money, unlimited, with the oldest *unpaid* bill's dates.
 *
 * "Overdue" and "since" come from FIFO (`buildCustomerLedger`): payments settle the oldest bill
 * first, and the first bill they do not cover is where the unpaid money starts. The old query took
 * `MIN(due_date)` over every credit bill, paid ones included, so a customer who had cleared last
 * year's bill and owed only on yesterday's was reported as a year overdue.
 *
 * `netOutstanding` is the sum over every customer, advances (negative balances) included -- the
 * figure the dashboard's receivables tile shows for this branch. `rows` are the customers who owe.
 */
const getCustomerOutstandingRows = async (pool, branchId, settings) => {
  const inputs = await getCustomerReceivableInputs(pool, branchId);
  const mobileBy = new Map();
  for (const row of [...inputs.customerBills, ...inputs.customers]) {
    const key = contactKey(row.customer_id);
    if (!mobileBy.has(key) && row.mobile_number) mobileBy.set(key, row.mobile_number);
  }
  const ledger = buildCustomerLedger(inputs);
  const netOutstanding = roundCurrency(ledger.reduce((sum, row) => sum + toNumber(row.billed_amount) - toNumber(row.credited_amount), 0));
  const rows = ledger
    .filter((row) => toNumber(row.outstanding_amount) > 0)
    .map((row) => {
      const overdueDays = calculateOverdueDays(row.next_due_date);
      const outstanding = roundCurrency(row.outstanding_amount);
      return {
        customer_id: row.customer_id,
        customer_name: row.customer_name,
        mobile_number: maskPhone(mobileBy.get(contactKey(row.customer_id))),
        oldest_invoice_date: row.unpaid_since,
        oldest_due_date: row.next_due_date,
        last_payment_date: row.last_payment_date,
        outstanding_amount: outstanding,
        overdue_days: overdueDays,
        due_status: classifyDueStatus(row.next_due_date, new Date(), settings.thresholds),
        risk_classification: classifyCustomerRisk({ overdueDays: overdueDays || 0, outstanding }, settings.thresholds),
        promised_payment_date: null,
        average_payment_delay_days: null,
      };
    })
    .sort((a, b) => (b.outstanding_amount - a.outstanding_amount)
      || String(a.oldest_due_date || "9999-12-31").localeCompare(String(b.oldest_due_date || "9999-12-31")));
  return { rows, netOutstanding };
};

/**
 * Totals over every row, then the rows cut to `FACT_ROW_LIMIT` for the model. `shownCount` says how
 * many rows the fact carries, so "50 of 63" is visible rather than reading as "63".
 */
const outstandingFactSummary = (rows, extra = {}) => ({
  totalOutstanding: roundCurrency(rows.reduce((sum, row) => sum + toNumber(row.outstanding_amount), 0)),
  count: rows.length,
  shownCount: Math.min(rows.length, FACT_ROW_LIMIT),
  ...extra,
});

const getCustomerOutstanding = async (pool, branchId, settings) => {
  const { rows, netOutstanding } = await getCustomerOutstandingRows(pool, branchId, settings);
  return buildFact("customer_outstanding", "Accounts", "Current outstanding", rows.slice(0, FACT_ROW_LIMIT), outstandingFactSummary(rows, { netOutstanding }));
};

/**
 * The three `due_status` values that mean the money is late.
 *
 * This list was written out three times -- here, in `runAlertRules`, and now in the dues panel --
 * and three copies of a classification drift apart the first time a fourth status is added. The
 * overdue alert (`CUSTOMER_PAYMENT_OVERDUE`) and the prepared-reminder panel have to agree about
 * which customers are late, or the bell and the panel will show different people for the same
 * reason and neither will look wrong.
 */
const OVERDUE_DUE_STATUSES = Object.freeze(["OVERDUE", "SERIOUSLY_OVERDUE", "CRITICAL_OUTSTANDING"]);

const getOverdueCustomerInvoices = async (pool, branchId, settings) => {
  const { rows: outstanding } = await getCustomerOutstandingRows(pool, branchId, settings);
  const rows = outstanding.filter((row) => OVERDUE_DUE_STATUSES.includes(row.due_status));
  return buildFact("overdue_customer_invoices", "Customer Ledgers", "Current outstanding", rows.slice(0, FACT_ROW_LIMIT), {
    totalOverdue: roundCurrency(rows.reduce((sum, row) => sum + row.outstanding_amount, 0)),
    count: rows.length,
    shownCount: Math.min(rows.length, FACT_ROW_LIMIT),
  });
};

/**
 * Entity ids are opaque strings, and the two halves of the dues panel are joined on one.
 *
 * `getCustomerReceivableInputs` keys on `matched.customer_id` and the contact query returns
 * `c.id`; both arrive from `pg` as whatever the column type deserialises to. Coercing either side
 * with `Number()` is the join failure `CLAUDE.md` records -- "004" and 4 are different entities --
 * and here it would not empty the table, it would attach one customer's phone number to another
 * customer's debt. A string key on both sides, or nothing.
 */
const contactKey = (value) => String(value ?? "").trim();

/**
 * Whether each customer can be messaged at all, for the customers who have traded at this branch.
 *
 * Deliberately a second query rather than two more columns on `getCustomerOutstanding`. That
 * function's rows become `facts`: they go into the model prompt, the thirty-minute answer cache and
 * the audit trail, which is exactly why `mobile_number` is masked there. Putting a dialable number
 * on those rows would push the shop's whole debtor contact list through all three.
 *
 * Scoped through `sales.branch_id` rather than through `customers`, which is company-wide master
 * data with no branch column of its own (docs/branch-isolation-audit.md 1.1). Joining through the
 * sales that earned the debt is both the honest scope -- these are the customers who bought here --
 * and a real tenancy predicate, which `tenancyCoverage.test.js` measures rather than assumes.
 */
const getCustomerContactChannels = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  // Matched as the receivable is matched -- `SALE_CUSTOMER_MATCH_LATERAL_SQL` -- so a customer whose
  // bills carry only a mobile number or a name still has his contact row found here, rather than
  // owing money in the panel while showing "no number on file".
  const result = await pool.query(`
    SELECT DISTINCT
      c.id AS customer_id,
      c.whatsapp_number,
      c.mobile_number,
      c.whatsapp_opt_in
    FROM sales s
    ${SALE_CUSTOMER_MATCH_LATERAL_SQL}
    JOIN customers c ON c.id = matched.customer_id
    WHERE s.branch_id = $1
  `, [branch]);
  const byCustomer = new Map();
  for (const row of result.rows) byCustomer.set(contactKey(row.customer_id), row);
  return byCustomer;
};

/**
 * The shop's own name, for the message that has to say who it is from.
 *
 * "" when it cannot be read, and the draft then says "aapki dukaan se" rather than naming a shop
 * that does not exist. A settings read failing must not take the dues list down with it.
 */
const getBusinessName = async (pool) => {
  try {
    const result = await pool.query("SELECT business_name FROM business_settings WHERE id = 1");
    return cleanText(result.rows[0]?.business_name);
  } catch (error) {
    // Not swallowed into a zero: the empty name is reported on the payload as `shop_name`, the
    // draft visibly says "aapki dukaan se" instead of naming a shop, and the reason is logged. A
    // settings read failing must not take the whole dues list down with it.
    console.warn("FROST dues panel could not read the shop name", error.message);
    return "";
  }
};

/**
 * Every customer who owes money, with a message the owner could send them -- and nothing that sends it.
 *
 * The owner asked that FROST either message customers who owe him money or remind him about them.
 * This is the reminding half, and the messaging half is deliberately absent: the draft is a string
 * on a row. `POST /api/whatsapp/send-document` is not called here, is not scheduled here, and is
 * not made reachable from here. It spends the shop's live WhatsApp Cloud credentials against real
 * customers, so the only version of this that is safe to ship is one where a person read the words
 * and pressed send for that one message.
 *
 * Every customer with a balance is returned, not only the late ones, because the summary and the
 * table have to be derived from the same filtered source -- a panel whose total comes from one
 * collection and whose rows come from another eventually disagrees, and the disagreement reads as
 * data loss. `due_status` and `overdue_count` are on the payload so the panel can narrow it without
 * asking for a different list.
 */
const getCustomerDueReminders = async (pool, branchId, settings) => {
  // Every debtor, not the fact's top fifty: the panel's total is the shop's total.
  const [outstanding, contacts, shopName] = await Promise.all([
    getCustomerOutstandingRows(pool, branchId, settings),
    getCustomerContactChannels(pool, branchId),
    getBusinessName(pool),
  ]);
  const customers = outstanding.rows.map((row) => {
    // `mobile_number` arrives from the fact query already masked. Dropping it before the contact
    // row is merged keeps one field from meaning two different things -- a masked string and a real
    // number -- which is how "has a number" and "has four visible digits" quietly become the same
    // question.
    const { mobile_number: maskedByFactQuery, ...figures } = row;
    const contact = contacts.get(contactKey(row.customer_id)) || {};
    return prepareCustomerDueReminder({ ...figures, ...contact }, { shopName, maskNumber: maskPhone });
  });
  const countWhere = (predicate) => customers.filter(predicate).length;
  return {
    shop_name: shopName,
    customers,
    summary: {
      count: customers.length,
      total_outstanding: roundCurrency(customers.reduce((sum, customer) => sum + toNumber(customer.outstanding_amount), 0)),
      overdue_count: countWhere((customer) => OVERDUE_DUE_STATUSES.includes(customer.due_status)),
      ready_for_review: countWhere((customer) => customer.contact_status === CONTACT_STATUS.READY),
      no_number: countWhere((customer) => customer.contact_status === CONTACT_STATUS.NO_NUMBER),
      opted_out: countWhere((customer) => customer.contact_status === CONTACT_STATUS.OPTED_OUT),
    },
  };
};

/**
 * Every supplier's balance at this branch, with the day its oldest unpaid purchase was made.
 *
 * The formula is `getSupplierSummaryRows` in `server.js`, in its branch scope: opening balance plus
 * completed, non-cancelled purchases (gross), less purchase rebates, less what was paid on the
 * purchase, less supplier payments and their rebates. It used to be `SUM(purchases.balance_amount)`,
 * which no supplier payment ever updates: Accounts showed ₹0 owed while FROST said "pay ₹10,000".
 * A `BILL_PENDING` purchase is not in the balance, as on the server; it is counted separately.
 *
 * Every supplier of this branch's company (or with no company recorded) is returned, zero balances
 * included -- "Verma ko kitna dena hai" about a supplier owed nothing is answered "nothing now", not
 * "I could not find Verma". As on the server, a supplier's `opening_balance` is counted in branch
 * scope.
 *
 * "Since when" is FIFO over the purchases (`oldestUnpaidPurchaseDates`): payments settle the
 * opening balance first, then the oldest purchase.
 */
const getSupplierBalanceRows = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const balances = await pool.query(`
    WITH purchase_summary AS (
      SELECT
        supplier_id,
        SUM(COALESCE(NULLIF(gross_amount, 0), total_amount, 0)) AS total_purchases,
        SUM(COALESCE(rebate_amount, 0)) AS purchase_rebate,
        SUM(COALESCE(paid_amount, 0)) AS purchase_paid
      FROM purchases
      WHERE supplier_id IS NOT NULL
        AND branch_id = $1
        AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND COALESCE(purchase_bill_status, 'BILL_COMPLETED') = 'BILL_COMPLETED'
      GROUP BY supplier_id
    ),
    payment_summary AS (
      SELECT
        supplier_id,
        SUM(payment_amount) AS total_paid,
        SUM(rebate_amount) AS payment_rebate
      FROM supplier_payments
      WHERE cancelled = FALSE
        AND branch_id = $1
      GROUP BY supplier_id
    ),
    pending_bills AS (
      SELECT supplier_id, COUNT(*)::INTEGER AS pending_bill_count
      FROM purchases
      WHERE supplier_id IS NOT NULL
        AND branch_id = $1
        AND COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND purchase_bill_status = 'BILL_PENDING'
      GROUP BY supplier_id
    )
    SELECT
      s.id AS supplier_id,
      s.supplier_name,
      COALESCE(s.opening_balance, 0) AS opening_balance,
      COALESCE(pay.total_paid, 0) + COALESCE(pay.payment_rebate, 0) AS payment_credit,
      COALESCE(pb.pending_bill_count, 0) AS pending_bill_count,
      ROUND((
        COALESCE(s.opening_balance, 0)
        + COALESCE(ps.total_purchases, 0)
        - COALESCE(ps.purchase_rebate, 0)
        - COALESCE(ps.purchase_paid, 0)
        - COALESCE(pay.total_paid, 0)
        - COALESCE(pay.payment_rebate, 0)
      )::NUMERIC, 2) AS outstanding_amount
    FROM suppliers s
    LEFT JOIN purchase_summary ps ON ps.supplier_id = s.id
    LEFT JOIN payment_summary pay ON pay.supplier_id = s.id
    LEFT JOIN pending_bills pb ON pb.supplier_id = s.id
    WHERE ${branchCompanyAccountFilter("s")}
  `, [branch]);
  // The same purchases, one row each, with what is still owed on each after its own rebate and
  // payment. Fully settled purchases cannot move the FIFO and are left out of the read.
  const purchases = await pool.query(`
    SELECT
      p.id,
      p.supplier_id,
      COALESCE(p.bill_date, p.purchase_date) AS purchase_date,
      COALESCE(NULLIF(p.gross_amount, 0), p.total_amount, 0) - COALESCE(p.rebate_amount, 0) - COALESCE(p.paid_amount, 0) AS amount_due
    FROM purchases p
    WHERE p.supplier_id IS NOT NULL
      AND p.branch_id = $1
      AND COALESCE(p.purchase_status, 'ACTIVE') <> 'CANCELLED'
      AND COALESCE(p.purchase_bill_status, 'BILL_COMPLETED') = 'BILL_COMPLETED'
      AND COALESCE(NULLIF(p.gross_amount, 0), p.total_amount, 0) - COALESCE(p.rebate_amount, 0) - COALESCE(p.paid_amount, 0) <> 0
    ORDER BY COALESCE(p.bill_date, p.purchase_date), p.id
  `, [branch]);
  const oldest = oldestUnpaidPurchaseDates({ suppliers: balances.rows, purchases: purchases.rows });
  return balances.rows.map((row) => ({
    supplier_id: row.supplier_id,
    supplier_name: row.supplier_name,
    outstanding_amount: roundCurrency(row.outstanding_amount),
    oldest_purchase_date: oldest.get(contactKey(row.supplier_id)) || null,
    pending_bill_count: Number.parseInt(row.pending_bill_count, 10) || 0,
  }));
};

/**
 * The suppliers this branch owes, largest first. Totals over all of them; rows cut for the model.
 * `netOutstanding` nets advances paid to suppliers, as the dashboard's payables tile does.
 */
const getSupplierOutstanding = async (pool, branchId) => {
  const all = await getSupplierBalanceRows(pool, branchId);
  const netOutstanding = roundCurrency(all.reduce((sum, row) => sum + toNumber(row.outstanding_amount), 0));
  const rows = all
    .filter((row) => toNumber(row.outstanding_amount) > 0)
    .sort((a, b) => (b.outstanding_amount - a.outstanding_amount) || String(a.supplier_name).localeCompare(String(b.supplier_name)));
  return buildFact("supplier_outstanding", "Purchases", "Current outstanding", rows.slice(0, FACT_ROW_LIMIT), outstandingFactSummary(rows, { netOutstanding }));
};

/**
 * Open COLLECT_PAYMENT and PAY_SUPPLIER reminders, dated or not.
 *
 * "Open" is what `getReminders` means by it -- anything not RESOLVED -- so a reminder the Reminders
 * list still shows is one this route still knows about. A snooze that has not run out is flagged
 * rather than filtered, against the database's clock: the popup must stay quiet until it ends, while
 * the account's row in the panel still shows that a reminder exists.
 *
 * The account's name is joined here for a reminder whose account has no ledger row at this branch,
 * so a settled reminder still says whose it was. `id::text` against the stored string, never the
 * other way round: `linked_entity_id` is an opaque string, and "004" must not find customer 4.
 */
const getOpenPaymentReminders = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT
      r.id,
      r.reminder_type,
      r.linked_entity_type,
      r.linked_entity_id,
      r.due_at,
      r.status,
      (r.status = 'SNOOZED' AND COALESCE(r.snoozed_until > CURRENT_TIMESTAMP, FALSE)) AS currently_snoozed,
      COALESCE(c.customer_name, sp.supplier_name) AS linked_entity_name
    FROM ai_reminders r
    LEFT JOIN customers c ON r.linked_entity_type = 'customer' AND c.id::text = r.linked_entity_id
    LEFT JOIN suppliers sp ON r.linked_entity_type = 'supplier' AND sp.id::text = r.linked_entity_id
    WHERE r.status <> 'RESOLVED'
      AND r.branch_id = $1
      AND r.reminder_type IN ('COLLECT_PAYMENT', 'PAY_SUPPLIER')
    ORDER BY r.due_at NULLS LAST, r.id
  `, [branch]);
  // The stored day, not the server's reading of it -- see `reminderDueAtWallClock`.
  return result.rows.map((row) => ({ ...row, due_at: reminderDueAtWallClock(row.due_at) }));
};

const getPaymentsDueInputs = async (pool, branchId) => {
  const { customers, customerBills } = await getCustomerReceivableInputs(pool, branchId);
  const suppliers = await getSupplierBalanceRows(pool, branchId);
  const reminders = await getOpenPaymentReminders(pool, branchId);
  return { customers, customerBills, suppliers, reminders };
};

/**
 * The answer to a PAYMENTS question, and the `payments_due` fact that grounds it.
 *
 * Built from the same inputs as `GET /api/ai/payments-due` for the same day, so "aaj kisse payment
 * maangna hai" in the chat and the popup on the screen cannot name different people.
 */
const answerDuesQuestion = async (pool, branchId, question, date = toDateKey()) => {
  const inputs = await getPaymentsDueInputs(pool, branchId);
  const paymentsDue = buildPaymentsDue({ date, ...inputs });
  const dues = buildDuesAnswer({
    question,
    customers: buildCustomerLedger(inputs),
    suppliers: buildSupplierLedger(inputs.suppliers),
    paymentsDue,
  });
  return {
    answer: dues.answer,
    fact: buildFact("payments_due", "Accounts", `Balances as of ${shortDay(date)}`, dues.rows, dues.summary),
  };
};

/**
 * The account a spoken reminder names, when there is exactly one and the words point its way.
 * See `linkReminderDraft`; this only reads the names it matches against.
 */
const linkSpokenReminder = async (pool, branchId, question, title) => {
  const { customers, customerBills } = await getCustomerReceivableInputs(pool, branchId);
  const suppliers = await getSupplierBalanceRows(pool, branchId);
  return linkReminderDraft({
    question,
    title,
    customers: buildCustomerLedger({ customers, customerBills }),
    suppliers: buildSupplierLedger(suppliers),
  });
};

/**
 * `limit: null` reads every pending bill. The facts keep their fifty rows; `runAlertRules` needs
 * the whole set, because a bill left out of it is treated as completed and its alert resolved.
 */
const getPendingPurchaseBills = async (pool, branchId, { limit = 50 } = {}) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id, p.supplier_id, COALESCE(s.supplier_name, p.supplier_name, 'Supplier') AS supplier_name,
           p.purchase_date, p.bill_number, p.net_payable, p.balance_amount, p.purchase_bill_status,
           DATE_PART('day', CURRENT_DATE::timestamp - COALESCE(p.purchase_date, CURRENT_DATE)::timestamp)::INTEGER AS pending_days
    FROM purchases p
    LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE COALESCE(p.purchase_status, 'ACTIVE') <> 'CANCELLED'
      AND p.purchase_bill_status = 'BILL_PENDING'
      AND p.branch_id = $1
    ORDER BY p.purchase_date, p.id
    ${limit === null ? "" : `LIMIT ${Number(limit)}`}
  `, [branch]);
  const rows = result.rows.map((row) => ({ ...row, net_payable: roundCurrency(row.net_payable), balance_amount: roundCurrency(row.balance_amount) }));
  return buildFact("pending_purchase_bills", "Pending Bills", "Current pending purchase bills", rows, { count: rows.length });
};

/**
 * Products at or under their minimum at this branch.
 *
 * Only this branch's company's products that are not deleted, and only products this branch has
 * ever held a lot of: a fruit the shop has never stocked is not "out of stock" here, and another
 * company's catalogue must not appear at all. `limit: null` reads the whole set -- `runAlertRules`
 * resolves the alert of every product missing from it, so it must not be cut at fifty.
 */
const getLowStockProducts = async (pool, branchId, { limit = 50 } = {}) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id, p.product_name, p.category, p.unit, COALESCE(p.minimum_stock, 0) AS minimum_stock,
           COALESCE(SUM(CASE WHEN COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED' THEN ib.remaining_qty ELSE 0 END), 0) AS available_stock,
           COUNT(ib.id) FILTER (WHERE COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED') AS lot_count
    FROM products p
    LEFT JOIN inventory_batches ib ON ib.product_id = p.id AND ib.branch_id = $1
    WHERE p.active IS DISTINCT FROM FALSE
      AND p.deleted_at IS NULL
      AND ${branchCompanyAccountFilter("p")}
    GROUP BY p.id
    HAVING COUNT(ib.id) > 0
      AND COALESCE(SUM(CASE WHEN COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED' THEN ib.remaining_qty ELSE 0 END), 0) <= GREATEST(COALESCE(p.minimum_stock, 0), 0)
    ORDER BY available_stock ASC, p.product_name
    ${limit === null ? "" : `LIMIT ${Number(limit)}`}
  `, [branch]);
  const rows = result.rows.map((row) => ({
    ...row,
    available_stock: Number(row.available_stock || 0),
    minimum_stock: Number(row.minimum_stock || 0),
    severity: Number(row.available_stock || 0) <= 0 ? "CRITICAL" : "HIGH",
  }));
  return buildFact("low_stock_products", "Inventory Lots", "Current stock", rows, { count: rows.length });
};

const getStockRunoutForecast = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const productResult = await pool.query(`
    SELECT p.id, p.product_name, p.unit, COALESCE(SUM(ib.remaining_qty), 0) AS available_stock
    FROM products p
    LEFT JOIN inventory_batches ib ON ib.product_id = p.id AND COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED' AND ib.branch_id = $1
    WHERE p.active IS DISTINCT FROM FALSE
      AND p.deleted_at IS NULL
      AND ${branchCompanyAccountFilter("p")}
    GROUP BY p.id
    ORDER BY p.product_name
    LIMIT 50
  `, [branch]);
  const rows = [];
  for (const product of productResult.rows) {
    const salesResult = await pool.query(`
      SELECT s.sale_date, SUM(si.quantity) AS quantity
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE si.product_id = $1
        AND s.sale_date >= CURRENT_DATE - INTERVAL '14 days'
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $2
      GROUP BY s.sale_date
      ORDER BY s.sale_date DESC
    `, [product.id, branch]);
    rows.push({
      ...product,
      available_stock: Number(product.available_stock || 0),
      forecast: forecastStockRunout({ availableStock: product.available_stock, dailySales: salesResult.rows }),
    });
  }
  return buildFact("stock_runout_forecast", "Inventory Lots", "Last 14 days sales", rows, { count: rows.length });
};

const getDailySalesSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT COUNT(*)::INTEGER AS bill_count,
           COALESCE(SUM(total_amount), 0) AS total_sales,
           COALESCE(SUM(profit), 0) AS estimated_profit,
           COALESCE(SUM(invoice_discount_amount + item_discount_amount), 0) AS discount_amount
    FROM sales
    WHERE sale_date BETWEEN $1 AND $2
      AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'
      AND branch_id = $3
  `, [range.dateFrom, range.dateTo, branch]);
  return buildFact("daily_sales_summary", "POS Billing", range.label, [], {
    billCount: Number(result.rows[0]?.bill_count || 0),
    totalSales: roundCurrency(result.rows[0]?.total_sales),
    estimatedGrossProfit: roundCurrency(result.rows[0]?.estimated_profit),
    discountAmount: roundCurrency(result.rows[0]?.discount_amount),
  });
};

const getGrossProfitSummary = async (pool, branchId, range) => getDailySalesSummary(pool, branchId, range);

const getExpenseSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT category, COALESCE(SUM(amount), 0) AS total_amount, COUNT(*)::INTEGER AS expense_count
    FROM expenses
    WHERE expense_date BETWEEN $1 AND $2 AND COALESCE(status, 'ACTIVE') <> 'CANCELLED'
      AND branch_id = $3
    GROUP BY category
    ORDER BY total_amount DESC
    LIMIT 20
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => ({ ...row, total_amount: roundCurrency(row.total_amount) }));
  return buildFact("expense_summary", "Expenses", range.label, rows, {
    totalExpenses: roundCurrency(rows.reduce((sum, row) => sum + row.total_amount, 0)),
  });
};

const getWasteSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.product_name, SUM(w.quantity) AS waste_quantity, SUM(w.cost_amount) AS cost_amount
    FROM waste_entries w
    LEFT JOIN products p ON p.id = w.product_id
    WHERE w.waste_date BETWEEN $1 AND $2
      AND w.branch_id = $3
      AND COALESCE(w.waste_status, 'ACTIVE') <> 'CANCELLED'
    GROUP BY p.product_name
    ORDER BY cost_amount DESC NULLS LAST, waste_quantity DESC
    LIMIT 20
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => ({ ...row, waste_quantity: Number(row.waste_quantity || 0), cost_amount: roundCurrency(row.cost_amount) }));
  return buildFact("waste_summary", "Waste", range.label, rows, {
    totalWasteCost: roundCurrency(rows.reduce((sum, row) => sum + row.cost_amount, 0)),
  });
};

const getProductSalesRanking = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id AS product_id, p.product_name, p.unit,
           SUM(si.quantity) AS quantity_sold,
           SUM(si.amount) AS sale_amount,
           SUM(si.profit) AS profit_amount
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    LEFT JOIN products p ON p.id = si.product_id
    WHERE s.sale_date BETWEEN $1 AND $2
      AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
      AND s.branch_id = $3
    GROUP BY p.id, p.product_name, p.unit
    ORDER BY quantity_sold DESC
    LIMIT 20
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => ({
    ...row,
    quantity_sold: Number(row.quantity_sold || 0),
    sale_amount: roundCurrency(row.sale_amount),
    profit_amount: roundCurrency(row.profit_amount),
  }));
  return buildFact("product_sales_ranking", "Sales History", range.label, rows, {
    highestSelling: rows.slice(0, 5),
    lowestSelling: rows.slice(-5).reverse(),
  });
};

/**
 * How much of each product was sold in the period, from the books (owner, 5 Dec 2026): sold,
 * returned and net quantity per product and unit, with no LIMIT, for every product this shop
 * stocks or sold. When the question names products ("kinnow kitna bika"), `summary.named` holds
 * just those, including the ones that sold nothing, because "nothing sold" is the answer then.
 */
const getStockSoldByProduct = async (pool, branchId, range, question = "") => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    WITH sold AS (
      SELECT si.product_id, SUM(si.quantity) AS qty
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE s.sale_date BETWEEN $1 AND $2
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $3
      GROUP BY si.product_id
    ),
    returned AS (
      SELECT sri.product_id, SUM(sri.return_quantity) AS qty
      FROM sale_return_items sri
      JOIN sale_returns sr ON sr.id = sri.sale_return_id
      WHERE sr.return_date BETWEEN $1 AND $2 AND sr.branch_id = $3
      GROUP BY sri.product_id
    )
    SELECT p.id AS product_id, p.product_name, p.unit,
           COALESCE(sold.qty, 0) AS quantity_sold,
           COALESCE(returned.qty, 0) AS quantity_returned
    FROM products p
    LEFT JOIN sold ON sold.product_id = p.id
    LEFT JOIN returned ON returned.product_id = p.id
    WHERE sold.product_id IS NOT NULL OR returned.product_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM inventory_batches ib WHERE ib.product_id = p.id AND ib.branch_id = $3)
    ORDER BY quantity_sold DESC, p.product_name
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => {
    const sold = Number(row.quantity_sold || 0);
    const returned = Number(row.quantity_returned || 0);
    return { ...row, quantity_sold: sold, quantity_returned: returned, quantity_net: Math.round((sold - returned) * 1000) / 1000 };
  });
  const named = matchProductsInQuestion(rows, question);
  const totals = {};
  for (const row of rows) {
    const unit = String(row.unit || "units").toUpperCase();
    totals[unit] = Math.round(((totals[unit] || 0) + row.quantity_sold) * 1000) / 1000;
  }
  return buildFact("stock_sold_by_product", "Sales History", range.label, rows.filter((row) => row.quantity_sold || row.quantity_returned), {
    named,
    askedForProduct: named.length > 0,
    totalsByUnit: totals,
  });
};

const getInventoryNearingExpiry = async (pool, branchId, settings) => {
  const branch = requireBranchScope(branchId);
  const agingDays = Number(settings.thresholds.lotAgingDays || 20);
  const result = await pool.query(`
    SELECT ib.id, ib.product_id, p.product_name, ib.lot_name, ib.lot_size, ib.purchase_date,
           ib.remaining_qty, ib.unit,
           DATE_PART('day', CURRENT_DATE::timestamp - COALESCE(ib.purchase_date, CURRENT_DATE)::timestamp)::INTEGER AS lot_age_days
    FROM inventory_batches ib
    LEFT JOIN products p ON p.id = ib.product_id
    WHERE COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED'
      AND COALESCE(ib.remaining_qty, 0) > 0
      AND COALESCE(ib.purchase_date, CURRENT_DATE) <= CURRENT_DATE - ($1::TEXT || ' days')::interval
      AND ib.branch_id = $2
    ORDER BY lot_age_days DESC, ib.remaining_qty DESC
    LIMIT 30
  `, [agingDays, branch]);
  const rows = result.rows.map((row) => ({ ...row, remaining_qty: Number(row.remaining_qty || 0) }));
  return buildFact("inventory_nearing_expiry", "Inventory Lots", `Lots older than ${agingDays} days`, rows, { count: rows.length });
};

const getCustomerActivitySummary = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT c.id AS customer_id, c.customer_name, MAX(s.sale_date) AS last_purchase_date,
           DATE_PART('day', CURRENT_DATE::timestamp - MAX(s.sale_date)::timestamp)::INTEGER AS days_since_purchase,
           COUNT(s.id)::INTEGER AS purchase_count,
           COALESCE(SUM(s.total_amount), 0) AS total_sales
    FROM customers c
    LEFT JOIN sales s ON s.customer_id = c.id AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED' AND s.branch_id = $1
    WHERE c.active IS DISTINCT FROM FALSE AND c.system_account IS DISTINCT FROM TRUE
    GROUP BY c.id, c.customer_name
    HAVING MAX(s.sale_date) IS NULL OR MAX(s.sale_date) <= CURRENT_DATE - INTERVAL '30 days'
    ORDER BY last_purchase_date NULLS FIRST, total_sales DESC
    LIMIT 30
  `, [branch]);
  const rows = result.rows.map((row) => ({ ...row, total_sales: roundCurrency(row.total_sales) }));
  return buildFact("inactive_customers", "Customer Ledgers", "No purchase in 30+ days", rows, { count: rows.length });
};

const getCashDrawerSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    WITH cash_in AS (
      SELECT COALESCE(SUM(sp.amount), 0) AS amount
      FROM sale_payments sp
      JOIN sales s ON s.id = sp.sale_id
      WHERE s.sale_date BETWEEN $1 AND $2
        AND sp.payment_mode = 'CASH'
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $3
      UNION ALL
      SELECT COALESCE(SUM(payment_amount), 0) AS amount
      FROM customer_payments
      WHERE payment_date BETWEEN $1 AND $2 AND payment_mode = 'CASH' AND cancelled IS DISTINCT FROM TRUE
        AND branch_id = $3
    ),
    cash_out AS (
      SELECT COALESCE(SUM(amount), 0) AS amount
      FROM expenses
      WHERE expense_date BETWEEN $1 AND $2 AND payment_mode = 'CASH' AND COALESCE(status, 'ACTIVE') <> 'CANCELLED'
        AND branch_id = $3
      UNION ALL
      SELECT COALESCE(SUM(payment_amount), 0) AS amount
      FROM supplier_payments
      WHERE payment_date BETWEEN $1 AND $2 AND payment_mode = 'CASH' AND cancelled IS DISTINCT FROM TRUE
        AND branch_id = $3
    )
    SELECT
      (SELECT COALESCE(SUM(amount), 0) FROM cash_in) AS cash_in,
      (SELECT COALESCE(SUM(amount), 0) FROM cash_out) AS cash_out
  `, [range.dateFrom, range.dateTo, branch]);
  const cashIn = roundCurrency(result.rows[0]?.cash_in);
  const cashOut = roundCurrency(result.rows[0]?.cash_out);
  return buildFact("cash_drawer_summary", "Payments", range.label, [], {
    cashIn,
    cashOut,
    expectedDrawerCash: roundCurrency(cashIn - cashOut),
  });
};

const getSupplierMarginSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT COALESCE(sup.supplier_name, ib.supplier_name, 'Supplier') AS supplier_name,
           SUM(si.amount) AS sale_amount,
           SUM(si.cost_amount) AS cost_amount,
           SUM(si.profit) AS profit_amount,
           CASE WHEN SUM(si.amount) > 0 THEN (SUM(si.profit) / SUM(si.amount)) * 100 ELSE 0 END AS margin_percent
    FROM sale_batch_allocations siba
    JOIN sale_items si ON si.id = siba.sale_item_id
    JOIN sales s ON s.id = si.sale_id
    LEFT JOIN inventory_batches ib ON ib.id = siba.inventory_batch_id
    LEFT JOIN suppliers sup ON sup.id = ib.supplier_id
    WHERE s.sale_date BETWEEN $1 AND $2
      AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
      AND s.branch_id = $3
    GROUP BY COALESCE(sup.supplier_name, ib.supplier_name, 'Supplier')
    ORDER BY margin_percent DESC, profit_amount DESC
    LIMIT 20
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => ({
    ...row,
    sale_amount: roundCurrency(row.sale_amount),
    cost_amount: roundCurrency(row.cost_amount),
    profit_amount: roundCurrency(row.profit_amount),
    margin_percent: Number(toNumber(row.margin_percent).toFixed(2)),
  }));
  return buildFact("supplier_margin_summary", "Purchases", range.label, rows, { count: rows.length });
};

const getMemoryRows = async (pool, branchId, query = {}) => {
  const values = [requireBranchScope(branchId)];
  const filters = ["branch_id = $1"];
  if (query.status) {
    values.push(String(query.status).toUpperCase());
    filters.push(`approval_status = $${values.length}`);
  }
  if (query.type) {
    values.push(normalizeMemoryType(query.type));
    filters.push(`memory_type = $${values.length}`);
  }
  if (query.entity_type) {
    values.push(cleanText(query.entity_type));
    filters.push(`entity_type = $${values.length}`);
  }
  if (query.search) {
    values.push(`%${cleanText(query.search).toLowerCase()}%`);
    filters.push(`(LOWER(title) LIKE $${values.length} OR LOWER(content) LIKE $${values.length})`);
  }
  const result = await pool.query(
    `
    SELECT *
    FROM frost_memories
    WHERE ${filters.join(" AND ")}
    ORDER BY approval_status = 'PENDING_OWNER_APPROVAL' DESC, updated_at DESC, id DESC
    LIMIT 200
    `,
    values
  );
  return result.rows;
};

const buildMemoryDraftFromText = (text = "") => {
  const content = cleanText(text);
  const lower = content.toLowerCase();
  let memoryType = "approved_ai_observations";
  let entityType = "";
  if (lower.includes("prefer")) memoryType = "owner_preferences";
  if (lower.includes("customer") || lower.includes("traders")) {
    memoryType = "customer_notes";
    entityType = "customer";
  }
  if (lower.includes("supplier")) {
    memoryType = "supplier_notes";
    entityType = "supplier";
  }
  if (lower.includes("stock") || lower.includes("purchase") || lower.includes("mango") || lower.includes("apple")) {
    memoryType = "product_notes";
    entityType = "product";
  }
  if (lower.includes("usually") || lower.includes("normally")) memoryType = "recurring_patterns";
  return {
    memory_type: memoryType,
    entity_type: entityType,
    title: content.slice(0, 90) || "FROST memory proposal",
    content,
    confidence: lower.includes("remember") ? 0.85 : 0.55,
  };
};

const getInventoryPredictions = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const productResult = await pool.query(`
    SELECT p.id, p.product_name, p.unit, COALESCE(p.minimum_stock, 0) AS minimum_stock,
           COALESCE(SUM(CASE WHEN COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED' THEN ib.remaining_qty ELSE 0 END), 0) AS available_stock
    FROM products p
    LEFT JOIN inventory_batches ib ON ib.product_id = p.id AND ib.branch_id = $1
    WHERE p.active IS DISTINCT FROM FALSE
    GROUP BY p.id
    ORDER BY p.product_name
    LIMIT 80
  `, [branch]);
  const predictions = [];
  for (const product of productResult.rows) {
    const salesResult = await pool.query(`
      SELECT s.sale_date, SUM(si.quantity) AS quantity
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE si.product_id = $1
        AND s.sale_date >= CURRENT_DATE - INTERVAL '21 days'
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $2
      GROUP BY s.sale_date
      ORDER BY s.sale_date
    `, [product.id, branch]);
    const prediction = stockOutPrediction({ availableStock: product.available_stock, dailySales: salesResult.rows });
    predictions.push({
      type: "inventory_stockout",
      entity_type: "product",
      entity_id: product.id,
      title: `${product.product_name} stock forecast`,
      product_name: product.product_name,
      prediction_period: prediction.predictionPeriod || "Next 7 days",
      data_used: { sales_days: salesResult.rows.length, available_stock: Number(product.available_stock || 0), minimum_stock: Number(product.minimum_stock || 0) },
      confidence: prediction.confidence || 0,
      reason: prediction.reason,
      minimum_data_requirement: prediction.minimumDataRequirement,
      recommendation: prediction.status === "READY" && prediction.daysUntilStockOut <= 7 ? "Review purchase or transfer stock." : "No urgent reorder prediction.",
      payload: prediction,
    });
  }
  return predictions;
};

const getSalesPredictions = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT sale_date, SUM(total_amount) AS amount, SUM(profit) AS profit
    FROM sales
    WHERE sale_date >= CURRENT_DATE - INTERVAL '35 days'
      AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'
      AND branch_id = $1
    GROUP BY sale_date
    ORDER BY sale_date
  `, [branch]);
  const nextDay = salesRangePrediction({ dailySales: result.rows, minimumDataDays: 7, periodLabel: "Next day" });
  const nextWeek = salesRangePrediction({ dailySales: result.rows, minimumDataDays: 14, periodLabel: "Next 7 days" });
  return [
    {
      type: "sales_next_day",
      title: "Next-day expected sales range",
      prediction_period: "Next day",
      data_used: { sales_days: result.rows.length },
      confidence: nextDay.confidence || 0,
      reason: nextDay.reason,
      minimum_data_requirement: nextDay.minimumDataRequirement,
      recommendation: nextDay.status === "READY" ? "Use this as a planning range, not an exact forecast." : "Collect more sales history before forecasting.",
      payload: nextDay,
    },
    {
      type: "sales_next_7_days",
      title: "Next-7-day expected sales range",
      prediction_period: "Next 7 days",
      data_used: { sales_days: result.rows.length },
      confidence: nextWeek.confidence || 0,
      reason: nextWeek.reason,
      minimum_data_requirement: nextWeek.minimumDataRequirement,
      recommendation: nextWeek.status === "READY" ? "Compare purchases and staffing against this range." : "Insufficient history for weekly range.",
      payload: nextWeek,
    },
  ];
};

const getCashflowPredictions = async (pool, branchId, settings) => {
  const [customers, suppliers, pending] = await Promise.all([
    getCustomerOutstanding(pool, branchId, settings),
    getSupplierOutstanding(pool, branchId),
    getPendingPurchaseBills(pool, branchId),
  ]);
  const projectedIn = customers.summary.totalOutstanding * 0.35;
  const projectedOut = suppliers.summary.totalOutstanding + pending.rows.reduce((sum, row) => sum + Number(row.balance_amount || 0), 0);
  return [{
    type: "cashflow_7_day",
    title: "Projected cash requirement",
    prediction_period: "Next 7 days",
    data_used: { customer_outstanding: customers.summary.totalOutstanding, supplier_outstanding: suppliers.summary.totalOutstanding, pending_purchase_bills: pending.summary.count },
    confidence: customers.summary.count + suppliers.summary.count >= 2 ? 0.55 : 0.25,
    reason: "Receivable and payable balances with conservative expected collection ratio.",
    minimum_data_requirement: "At least customer or supplier balances",
    recommendation: projectedOut > projectedIn ? "Review collections before supplier payouts." : "Cashflow pressure appears manageable.",
    payload: { expectedCustomerCollectionsRange: [roundCurrency(projectedIn * 0.5), roundCurrency(projectedIn)], projectedCashRequirement: roundCurrency(projectedOut), projectedShortfallRisk: projectedOut > projectedIn ? "ATTENTION" : "LOW" },
  }];
};

const getWastePredictions = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id AS product_id, p.product_name, SUM(w.quantity) AS waste_quantity, SUM(w.cost_amount) AS waste_cost,
           COUNT(DISTINCT w.waste_date)::INTEGER AS waste_days
    FROM waste_entries w
    LEFT JOIN products p ON p.id = w.product_id
    WHERE w.waste_date >= CURRENT_DATE - INTERVAL '21 days'
      AND w.branch_id = $1
      AND COALESCE(w.waste_status, 'ACTIVE') <> 'CANCELLED'
    GROUP BY p.id, p.product_name
    ORDER BY waste_cost DESC NULLS LAST
    LIMIT 30
  `, [branch]);
  return result.rows.map((row) => ({
    type: "waste_trend",
    entity_type: "product",
    entity_id: row.product_id,
    title: `${row.product_name || "Product"} waste trend`,
    prediction_period: "Next 7 days",
    data_used: { waste_days: row.waste_days, waste_quantity: Number(row.waste_quantity || 0), waste_cost: roundCurrency(row.waste_cost) },
    confidence: Number(row.waste_days || 0) >= 3 ? 0.55 : 0.25,
    reason: Number(row.waste_days || 0) >= 3 ? "Repeated waste entries in recent 21 days." : "Insufficient repeated waste history.",
    minimum_data_requirement: "3 waste days in last 21 days",
    recommendation: Number(row.waste_days || 0) >= 3 ? "Investigate lot quality, pricing, and movement." : "Monitor further before acting.",
    payload: { status: Number(row.waste_days || 0) >= 3 ? "READY" : "INSUFFICIENT_DATA" },
  }));
};

const getProfitAdvisorRows = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id AS product_id, p.product_name, p.selling_rate,
           COALESCE(AVG(NULLIF(ib.purchase_rate, 0)), 0) AS avg_purchase_cost,
           COALESCE(SUM(CASE WHEN s.sale_date >= CURRENT_DATE - INTERVAL '30 days' AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED' THEN si.quantity ELSE 0 END), 0) AS recent_sales_quantity,
           COALESCE(SUM(CASE WHEN w.waste_date >= CURRENT_DATE - INTERVAL '30 days' THEN w.quantity ELSE 0 END), 0) AS recent_waste_quantity,
           COALESCE(SUM(CASE WHEN w.waste_date >= CURRENT_DATE - INTERVAL '30 days' THEN w.cost_amount ELSE 0 END), 0) AS recent_waste_cost
    FROM products p
    LEFT JOIN inventory_batches ib ON ib.product_id = p.id AND COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED' AND ib.branch_id = $1
    LEFT JOIN sale_items si ON si.product_id = p.id
    LEFT JOIN sales s ON s.id = si.sale_id AND s.branch_id = $1
    LEFT JOIN waste_entries w ON w.product_id = p.id AND w.branch_id = $1
    WHERE p.active IS DISTINCT FROM FALSE
    GROUP BY p.id, p.product_name, p.selling_rate
    ORDER BY p.product_name
    LIMIT 100
  `, [branch]);
  return result.rows.map((row) => {
    const margin = grossMarginPercent({ sellingRate: row.selling_rate, purchaseCost: row.avg_purchase_cost });
    const adjusted = wasteAdjustedMargin({
      saleAmount: Number(row.selling_rate || 0) * Number(row.recent_sales_quantity || 0),
      costAmount: Number(row.avg_purchase_cost || 0) * Number(row.recent_sales_quantity || 0),
      wasteCost: row.recent_waste_cost,
    });
    const action = margin !== null && margin < 10
      ? "review sale rate"
      : Number(row.recent_waste_quantity || 0) > 0
        ? "review waste cause"
        : "monitor margin";
    return {
      product_id: row.product_id,
      product_name: row.product_name,
      current_purchase_cost: roundCurrency(row.avg_purchase_cost),
      current_selling_rate: roundCurrency(row.selling_rate),
      estimated_gross_margin: margin,
      waste_adjusted_margin: adjusted,
      recent_sales_quantity: Number(row.recent_sales_quantity || 0),
      recent_waste: Number(row.recent_waste_quantity || 0),
      proposed_action: action,
      expected_impact_range: margin !== null && margin < 10 ? "May protect margin; not enough evidence to estimate exact sales lift." : "Operational review only.",
      confidence: margin === null ? 0.2 : 0.55,
      assumptions: ["Last 30 days sales and waste", "Average active lot purchase cost"],
    };
  });
};

const getAutonomousProductMetrics = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    WITH stock AS (
      SELECT product_id,
             SUM(CASE WHEN COALESCE(batch_status, 'ACTIVE') <> 'CANCELLED' THEN remaining_qty ELSE 0 END) AS available_stock,
             AVG(NULLIF(purchase_rate, 0)) AS avg_purchase_cost,
             MAX(supplier_name) AS suggested_supplier
      FROM inventory_batches
      WHERE branch_id = $1
      GROUP BY product_id
    ),
    sales30 AS (
      SELECT si.product_id, SUM(si.quantity) AS sold_qty, SUM(si.amount) AS sale_amount,
             SUM(si.cost_amount) AS cost_amount, SUM(si.profit) AS profit_amount,
             COUNT(DISTINCT s.sale_date) AS sale_days
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE s.sale_date >= CURRENT_DATE - INTERVAL '30 days'
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $1
      GROUP BY si.product_id
    ),
    sales7 AS (
      SELECT si.product_id, SUM(si.quantity) AS sold_qty
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE s.sale_date >= CURRENT_DATE - INTERVAL '7 days'
        AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
        AND s.branch_id = $1
      GROUP BY si.product_id
    ),
    waste30 AS (
      SELECT product_id, SUM(quantity) AS waste_qty, SUM(cost_amount) AS waste_cost
      FROM waste_entries
      WHERE waste_date >= CURRENT_DATE - INTERVAL '30 days'
        AND branch_id = $1
        AND COALESCE(waste_status, 'ACTIVE') <> 'CANCELLED'
      GROUP BY product_id
    ),
    pending AS (
      SELECT pi.product_id, SUM(pi.quantity) AS pending_qty
      FROM purchase_items pi
      JOIN purchases pu ON pu.id = pi.purchase_id
      WHERE COALESCE(pu.purchase_bill_status, 'BILL_COMPLETED') = 'BILL_PENDING'
        AND COALESCE(pu.purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND pu.branch_id = $1
      GROUP BY pi.product_id
    )
    SELECT p.id AS product_id, p.product_name, p.unit, p.selling_rate, p.minimum_stock,
           COALESCE(stock.available_stock, 0) AS available_stock,
           COALESCE(stock.avg_purchase_cost, 0) AS avg_purchase_cost,
           COALESCE(stock.suggested_supplier, '') AS suggested_supplier,
           COALESCE(sales30.sold_qty, 0) AS sold_qty_30,
           COALESCE(sales7.sold_qty, 0) AS sold_qty_7,
           COALESCE(sales30.sale_amount, 0) AS sale_amount_30,
           COALESCE(sales30.cost_amount, 0) AS cost_amount_30,
           COALESCE(sales30.profit_amount, 0) AS profit_amount_30,
           COALESCE(sales30.sale_days, 0) AS sale_days_30,
           COALESCE(waste30.waste_qty, 0) AS waste_qty_30,
           COALESCE(waste30.waste_cost, 0) AS waste_cost_30,
           COALESCE(pending.pending_qty, 0) AS pending_purchase_qty
    FROM products p
    LEFT JOIN stock ON stock.product_id = p.id
    LEFT JOIN sales30 ON sales30.product_id = p.id
    LEFT JOIN sales7 ON sales7.product_id = p.id
    LEFT JOIN waste30 ON waste30.product_id = p.id
    LEFT JOIN pending ON pending.product_id = p.id
    WHERE p.active IS DISTINCT FROM FALSE
    ORDER BY p.product_name
    LIMIT 120
  `, [branch]);
  return result.rows.map((row) => {
    const averageDailySale = Number(row.sold_qty_30 || 0) / 30;
    const recentAverageDailySale = Number(row.sold_qty_7 || 0) / 7;
    const demandTrend = averageDailySale > 0 ? (recentAverageDailySale - averageDailySale) / averageDailySale : 0;
    const wasteProbability = Number(row.sold_qty_30 || 0) + Number(row.waste_qty_30 || 0) > 0
      ? Number(row.waste_qty_30 || 0) / (Number(row.sold_qty_30 || 0) + Number(row.waste_qty_30 || 0))
      : 0;
    return {
      ...row,
      selling_rate: roundCurrency(row.selling_rate),
      available_stock: Number(row.available_stock || 0),
      avg_purchase_cost: roundCurrency(row.avg_purchase_cost),
      average_daily_sale: Number(averageDailySale.toFixed(3)),
      demand_trend: Number(demandTrend.toFixed(3)),
      waste_probability: Number(wasteProbability.toFixed(3)),
      margin_percent: grossMarginPercent({ sellingRate: row.selling_rate, purchaseCost: row.avg_purchase_cost }),
    };
  });
};

const getDynamicPricingIntelligence = async (pool, branchId) => {
  const rows = await getAutonomousProductMetrics(pool, branchId);
  return rows.map((row) => {
    const recommendation = dynamicPriceRecommendation({
      sellingRate: row.selling_rate,
      purchaseCost: row.avg_purchase_cost,
      availableStock: row.available_stock,
      averageDailySale: row.average_daily_sale,
      wasteProbability: row.waste_probability,
      demandTrend: row.demand_trend,
    });
    const verb = recommendation.action === "INCREASE" ? "Increase" : recommendation.action === "REDUCE" ? "Reduce" : "Keep";
    const actionText = recommendation.action === "KEEP"
      ? `Keep ${row.product_name} unchanged`
      : `${verb} ${row.product_name} ${roundCurrency(recommendation.changeAmount)}/${row.unit || "unit"}`;
    return {
      product_id: row.product_id,
      product_name: row.product_name,
      current_selling_rate: row.selling_rate,
      current_purchase_rate: row.avg_purchase_cost,
      current_stock: row.available_stock,
      margin_percent: row.margin_percent,
      waste_probability: row.waste_probability,
      seasonal_demand: row.demand_trend,
      action: recommendation.action,
      action_text: actionText,
      reason: recommendation.reason,
      expected_revenue_impact: roundCurrency(recommendation.expectedRevenueImpact),
      expected_profit_impact: roundCurrency(recommendation.expectedProfitImpact),
      confidence: recommendation.confidence,
      priority: recommendation.priority,
      action_class: "READ_ONLY",
      approval_required: false,
      confirmation_required_for_execution: true,
    };
  }).sort((a, b) => Number(b.confidence) - Number(a.confidence)).slice(0, 50);
};

const getSmartPurchasePlanner = async (pool, branchId) => {
  const rows = await getAutonomousProductMetrics(pool, branchId);
  return rows.map((row) => {
    const recommendation = purchasePlannerRecommendation({
      availableStock: row.available_stock,
      pendingPurchaseQty: row.pending_purchase_qty,
      averageDailySale: row.average_daily_sale,
      purchaseCost: row.avg_purchase_cost,
      sellingRate: row.selling_rate,
    });
    return {
      product_id: row.product_id,
      product_name: row.product_name,
      recommended_quantity: recommendation.recommendedQuantity || 0,
      suggested_supplier: row.suggested_supplier || "Review latest supplier",
      expected_cost: roundCurrency(recommendation.expectedCost),
      expected_margin: recommendation.expectedMargin,
      expected_stock_days: recommendation.expectedStockDays || null,
      current_stock: row.available_stock,
      pending_purchase_qty: Number(row.pending_purchase_qty || 0),
      average_daily_sale: row.average_daily_sale,
      status: recommendation.status,
      priority: recommendation.priority || "INFO",
      confidence: recommendation.confidence || 0,
      reason: recommendation.reason,
      action_class: "READ_ONLY",
      approval_required: false,
      confirmation_required_for_execution: true,
    };
  }).filter((item) => item.status !== "WAIT").sort((a, b) => Number(b.recommended_quantity) - Number(a.recommended_quantity)).slice(0, 50);
};

const getWastePreventionIntelligence = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const velocityRows = await getAutonomousProductMetrics(pool, branchId);
  const velocity = new Map(velocityRows.map((row) => [Number(row.product_id), row.average_daily_sale]));
  const result = await pool.query(`
    SELECT ib.id AS lot_id, ib.product_id, p.product_name, ib.batch_no, ib.purchase_qty, ib.remaining_qty,
           ib.purchase_rate, ib.purchase_date, ib.supplier_name,
           (CURRENT_DATE - ib.purchase_date)::INTEGER AS age_days
    FROM inventory_batches ib
    JOIN products p ON p.id = ib.product_id
    WHERE COALESCE(ib.batch_status, 'ACTIVE') <> 'CANCELLED'
      AND COALESCE(ib.remaining_qty, 0) > 0
      AND ib.branch_id = $1
    ORDER BY ib.purchase_date, ib.id
    LIMIT 120
  `, [branch]);
  return result.rows.map((row) => {
    const remainingRatio = Number(row.purchase_qty || 0) > 0 ? Number(row.remaining_qty || 0) / Number(row.purchase_qty || 0) : 0;
    const risk = wastePreventionScore({ ageDays: row.age_days, remainingRatio, averageDailySale: velocity.get(Number(row.product_id)) || 0 });
    return {
      lot_id: row.lot_id,
      product_id: row.product_id,
      product_name: row.product_name,
      batch_no: row.batch_no,
      supplier_name: row.supplier_name,
      purchase_date: row.purchase_date,
      remaining_qty: Number(row.remaining_qty || 0),
      freshness_score: risk.freshnessScore,
      expiry_risk: risk.expiryRisk,
      waste_probability: risk.wasteProbability,
      selling_priority: risk.sellingPriority,
      discount_recommendation: risk.discountRecommendation,
      color_status: risk.colorStatus,
      action_class: "READ_ONLY",
      approval_required: false,
      confirmation_required_for_execution: true,
    };
  });
};

const getCustomerIntelligence = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT c.id AS customer_id, c.customer_name,
           COUNT(DISTINCT s.id) AS purchase_count,
           MAX(s.sale_date) AS last_purchase_date,
           COALESCE(SUM(s.total_amount), 0) AS lifetime_value,
           CASE WHEN COUNT(DISTINCT s.id) > 0 THEN COALESCE(SUM(s.total_amount), 0) / COUNT(DISTINCT s.id) ELSE 0 END AS average_basket_value,
           STRING_AGG(DISTINCT p.product_name, ', ' ORDER BY p.product_name) AS favourite_fruits
    FROM customers c
    LEFT JOIN sales s ON s.customer_id = c.id AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED' AND s.branch_id = $1
    LEFT JOIN sale_items si ON si.sale_id = s.id
    LEFT JOIN products p ON p.id = si.product_id
    WHERE c.active IS DISTINCT FROM FALSE
    GROUP BY c.id, c.customer_name
    ORDER BY lifetime_value DESC, c.customer_name
    LIMIT 80
  `, [branch]);
  return result.rows.map((row) => {
    const daysSincePurchase = row.last_purchase_date ? Math.floor((Date.now() - new Date(row.last_purchase_date).getTime()) / 86400000) : null;
    const segment = customerIntelligenceSegment({
      daysSincePurchase,
      purchaseCount: row.purchase_count,
      lifetimeValue: row.lifetime_value,
      averageBasketValue: row.average_basket_value,
    });
    return {
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      favourite_fruits: row.favourite_fruits || "Not enough product history",
      purchase_frequency: Number(row.purchase_count || 0),
      average_basket_value: roundCurrency(row.average_basket_value),
      lifetime_value: roundCurrency(row.lifetime_value),
      last_purchase_date: row.last_purchase_date,
      days_since_purchase: daysSincePurchase,
      segment: segment.segment,
      risk: segment.risk,
      recommendation: segment.recommendation,
      expected_future_value: roundCurrency(Number(row.average_basket_value || 0) * Math.min(Number(row.purchase_count || 0) + 1, 6)),
      action_class: "READ_ONLY",
      approval_required: false,
      confirmation_required_for_execution: true,
    };
  });
};

const getSupplierIntelligence = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    WITH supplier_profit AS (
      SELECT COALESCE(sup.id, ib.supplier_id) AS supplier_id,
             COALESCE(sup.supplier_name, ib.supplier_name, 'Supplier') AS supplier_name,
             SUM(si.profit) AS profit_amount,
             SUM(si.amount) AS sale_amount
      FROM sale_batch_allocations siba
      JOIN sale_items si ON si.id = siba.sale_item_id
      LEFT JOIN inventory_batches ib ON ib.id = siba.inventory_batch_id
      LEFT JOIN suppliers sup ON sup.id = ib.supplier_id
      WHERE ib.branch_id = $1
      GROUP BY COALESCE(sup.id, ib.supplier_id), COALESCE(sup.supplier_name, ib.supplier_name, 'Supplier')
    ),
    supplier_purchases AS (
      SELECT COALESCE(s.id, ib.supplier_id) AS supplier_id,
             COALESCE(s.supplier_name, ib.supplier_name, 'Supplier') AS supplier_name,
             AVG(ib.purchase_rate) AS average_purchase_rate,
             COUNT(DISTINCT ib.id) AS purchase_count,
             MIN(ib.purchase_rate) AS lowest_rate,
             MAX(ib.purchase_rate) AS highest_rate
      FROM inventory_batches ib
      LEFT JOIN suppliers s ON s.id = ib.supplier_id
      WHERE ib.branch_id = $1
      GROUP BY COALESCE(s.id, ib.supplier_id), COALESCE(s.supplier_name, ib.supplier_name, 'Supplier')
    )
    SELECT COALESCE(sp.supplier_id, pp.supplier_id) AS supplier_id,
           COALESCE(sp.supplier_name, pp.supplier_name) AS supplier_name,
           COALESCE(pp.average_purchase_rate, 0) AS average_purchase_rate,
           COALESCE(pp.purchase_count, 0) AS purchase_count,
           COALESCE(sp.profit_amount, 0) AS profit_contribution,
           CASE WHEN COALESCE(sp.sale_amount, 0) > 0 THEN (sp.profit_amount / sp.sale_amount) * 100 ELSE 0 END AS margin_percent,
           CASE WHEN COALESCE(pp.lowest_rate, 0) > 0 THEN ((pp.highest_rate - pp.lowest_rate) / pp.lowest_rate) * 100 ELSE 0 END AS cost_spread_percent
    FROM supplier_profit sp
    FULL OUTER JOIN supplier_purchases pp ON pp.supplier_id IS NOT DISTINCT FROM sp.supplier_id AND pp.supplier_name = sp.supplier_name
    ORDER BY profit_contribution DESC, purchase_count DESC
    LIMIT 80
  `, [branch]);
  return result.rows.map((row) => {
    const score = supplierIntelligenceScore({
      marginPercent: row.margin_percent,
      costIncreasePercent: row.cost_spread_percent,
      purchaseCount: row.purchase_count,
    });
    return {
      supplier_id: row.supplier_id,
      supplier_name: row.supplier_name,
      average_purchase_rate: roundCurrency(row.average_purchase_rate),
      quality: "Use return and waste history for manual review",
      delivery_timing: "Not enough delivery timestamp data",
      payment_behaviour: "Review supplier ledger",
      return_percent: 0,
      reliability: score.reliability,
      profit_contribution: roundCurrency(row.profit_contribution),
      supplier_score: score.score,
      recommendation: score.recommendation,
      action_class: "READ_ONLY",
      approval_required: false,
      confirmation_required_for_execution: true,
    };
  });
};

const getProfitOptimizer = async (pool, branchId) => {
  const products = await getProfitAdvisorRows(pool, branchId);
  const supplierRows = await getSupplierIntelligence(pool, branchId);
  const topOpportunities = products.filter((item) => ["review sale rate", "review waste cause"].includes(item.proposed_action)).slice(0, 8);
  return {
    overall: {
      estimated_monthly_gain: roundCurrency(topOpportunities.reduce((sum, item) => sum + Math.max(0, Number(item.current_selling_rate || 0) - Number(item.current_purchase_cost || 0)) * Math.max(1, Number(item.recent_sales_quantity || 0)) * 0.05, 0)),
    },
    top_profit_opportunities: topOpportunities,
    top_loss_areas: products.filter((item) => Number(item.estimated_gross_margin || 0) < 10).slice(0, 8),
    highest_margin_fruits: [...products].sort((a, b) => Number(b.estimated_gross_margin || 0) - Number(a.estimated_gross_margin || 0)).slice(0, 8),
    lowest_margin_fruits: [...products].sort((a, b) => Number(a.estimated_gross_margin || 999) - Number(b.estimated_gross_margin || 999)).slice(0, 8),
    supplier_profitability: supplierRows.slice(0, 8),
    action_class: "READ_ONLY",
    approval_required: false,
    confirmation_required_for_execution: true,
  };
};

const getCashFlowPredictor = async (pool, branchId, settings) => {
  const base = (await getCashflowPredictions(pool, branchId, settings))[0];
  const requirement = Number(base.payload.projectedCashRequirement || 0);
  const collectionHigh = Number(base.payload.expectedCustomerCollectionsRange?.[1] || 0);
  const windows = [
    ["Today", 1],
    ["Tomorrow", 2],
    ["7 Days", 7],
    ["30 Days", 30],
  ];
  return windows.map(([label, days]) => ({
    period: label,
    incoming_cash: roundCurrency(collectionHigh * (days / 7)),
    outgoing_cash: roundCurrency(requirement * (days / 7)),
    working_capital: roundCurrency(collectionHigh * (days / 7) - requirement * (days / 7)),
    future_shortage: collectionHigh < requirement,
    supplier_payments_due: roundCurrency(requirement * (days / 7)),
    collection_expectations: roundCurrency(collectionHigh * (days / 7)),
    confidence: base.confidence,
    reason: base.reason,
  }));
};

const getDemandForecast = async (pool, branchId) => {
  const rows = await getAutonomousProductMetrics(pool, branchId);
  return rows.map((row) => ({
    product_id: row.product_id,
    product_name: row.product_name,
    expected_sales_7_days: Number((row.average_daily_sale * 7).toFixed(2)),
    expected_purchase: Math.max(0, Number((row.average_daily_sale * 7 - row.available_stock - Number(row.pending_purchase_qty || 0)).toFixed(2))),
    stock_shortage_warning: row.available_stock < row.average_daily_sale * 3,
    slow_moving: row.average_daily_sale < 0.1 && row.available_stock > 0,
    weekly_trend: row.demand_trend,
    monthly_trend: row.average_daily_sale,
    seasonality: "Recent trend only; festival calendar not configured",
    confidence: row.sale_days_30 >= 7 ? 0.62 : 0.35,
  })).sort((a, b) => Number(b.stock_shortage_warning) - Number(a.stock_shortage_warning) || b.expected_sales_7_days - a.expected_sales_7_days).slice(0, 60);
};

const getBusinessHealth = async (pool, branchId, settings) => {
  const range = getRange({ range: "today" });
  const [sales, lowStock, waste, customers, suppliers, cashflow] = await Promise.all([
    getDailySalesSummary(pool, branchId, range),
    getLowStockProducts(pool, branchId),
    getWasteSummary(pool, branchId, range),
    getCustomerIntelligence(pool, branchId),
    getSupplierIntelligence(pool, branchId),
    getCashFlowPredictor(pool, branchId, settings),
  ]);
  const salesScore = clampNumber(Number(sales.summary.totalSales || 0) > 0 ? 75 : 40, 0, 100);
  const profitScore = clampNumber(Number(sales.summary.estimatedGrossProfit || 0) > 0 ? 70 : 35, 0, 100);
  const inventoryScore = clampNumber(100 - lowStock.summary.count * 8, 0, 100);
  const wasteScore = clampNumber(100 - Number(waste.summary.totalWasteCost || 0) / 100, 0, 100);
  const customerScore = clampNumber(100 - customers.filter((item) => item.segment === "INACTIVE").length * 4, 0, 100);
  const supplierScoreValue = suppliers.length ? suppliers.reduce((sum, row) => sum + Number(row.supplier_score || 0), 0) / suppliers.length : 55;
  const cashFlowScore = cashflow[0]?.future_shortage ? 45 : 70;
  const outstandingScore = cashflow[0]?.future_shortage ? 45 : 70;
  const health = businessHealthScore({ salesScore, profitScore, inventoryScore, cashFlowScore, wasteScore, customerScore, supplierScore: supplierScoreValue, outstandingScore });
  return {
    ...health,
    components: { salesScore, profitScore, inventoryScore, cashFlowScore, wasteScore, customerScore, supplierScore: supplierScoreValue, outstandingScore },
    reason: "Weighted deterministic score across sales, profit, inventory, cashflow, waste, customers, suppliers and outstanding risk.",
  };
};

const buildOwnerDecisionCenterFromParts = ({ pricing, purchases, waste, customers, suppliers, profit, cashflow, demand, health }) => ({
  health,
  critical_alerts: [...waste.filter((item) => item.color_status === "Red"), ...demand.filter((item) => item.stock_shortage_warning)].slice(0, 8),
  warnings: pricing.filter((item) => ["HIGH", "ATTENTION"].includes(item.priority)).slice(0, 8),
  todays_opportunities: demand.filter((item) => item.expected_sales_7_days > 0).slice(0, 6),
  profit_opportunities: profit.top_profit_opportunities,
  waste_alerts: waste.filter((item) => item.color_status !== "Green").slice(0, 8),
  stock_alerts: purchases.slice(0, 8),
  payment_alerts: cashflow.filter((item) => item.future_shortage),
  purchase_suggestions: purchases.slice(0, 8),
  customer_opportunities: customers.filter((item) => ["VIP", "INACTIVE", "GROWING"].includes(item.segment)).slice(0, 8),
  supplier_opportunities: suppliers.filter((item) => item.recommendation !== "Monitor supplier").slice(0, 8),
  approval_policy: "All actions are recommendations only. Owner must approve, reject, modify or schedule.",
});

const getOwnerDecisionCenter = async (pool, branchId, settings) => {
  const [pricing, purchases, waste, customers, suppliers, profit, cashflow, demand, health] = await Promise.all([
    getDynamicPricingIntelligence(pool, branchId),
    getSmartPurchasePlanner(pool, branchId),
    getWastePreventionIntelligence(pool, branchId),
    getCustomerIntelligence(pool, branchId),
    getSupplierIntelligence(pool, branchId),
    getProfitOptimizer(pool, branchId),
    getCashFlowPredictor(pool, branchId, settings),
    getDemandForecast(pool, branchId),
    getBusinessHealth(pool, branchId, settings),
  ]);
  return buildOwnerDecisionCenterFromParts({ pricing, purchases, waste, customers, suppliers, profit, cashflow, demand, health });
};

const getPurchaseRecommendationFact = async (pool, branchId) => {
  const rows = await getSmartPurchasePlanner(pool, branchId);
  return buildFact("purchase_recommendations", "Purchase Planner", "Next purchase review", rows, {
    count: rows.length,
    estimatedCost: roundCurrency(rows.reduce((sum, row) => sum + Number(row.expected_cost || 0), 0)),
  });
};

const getSaleRateReviewFact = async (pool, branchId) => {
  const rows = (await getDynamicPricingIntelligence(pool, branchId)).filter((item) => item.action !== "KEEP");
  return buildFact("sale_rate_review", "Sale Rate Update", "Current pricing review", rows, {
    count: rows.length,
    estimatedProfitImpact: roundCurrency(rows.reduce((sum, row) => sum + Number(row.expected_profit_impact || 0), 0)),
  });
};

const getProductMarginSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT p.id AS product_id, p.product_name,
           SUM(si.amount) AS sale_amount,
           SUM(si.cost_amount) AS cost_amount,
           SUM(si.profit) AS profit_amount,
           CASE WHEN SUM(si.amount) > 0 THEN (SUM(si.profit) / SUM(si.amount)) * 100 ELSE 0 END AS margin_percent
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    LEFT JOIN products p ON p.id = si.product_id
    WHERE s.sale_date BETWEEN $1 AND $2
      AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
      AND s.branch_id = $3
    GROUP BY p.id, p.product_name
    ORDER BY margin_percent ASC, sale_amount DESC
    LIMIT 30
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = result.rows.map((row) => ({
    ...row,
    sale_amount: roundCurrency(row.sale_amount),
    cost_amount: roundCurrency(row.cost_amount),
    profit_amount: roundCurrency(row.profit_amount),
    margin_percent: Number(toNumber(row.margin_percent).toFixed(2)),
  }));
  return buildFact("product_margin_summary", "Reports", range.label, rows, { count: rows.length });
};

const getHighValueEditedBills = async (pool, branchId, settings, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT id, invoice_no, sale_date, total_amount, sale_status, edited_at, cancelled_at, edit_reason, cancellation_reason
    FROM sales
    WHERE sale_date BETWEEN $1 AND $2
      AND (sale_status IN ('EDITED', 'CANCELLED') OR edited_at IS NOT NULL OR cancelled_at IS NOT NULL)
      AND total_amount >= $3
      AND branch_id = $4
    ORDER BY total_amount DESC, sale_date DESC
    LIMIT 30
  `, [range.dateFrom, range.dateTo, settings.thresholds.highValueBillAmount, branch]);
  const rows = result.rows.map((row) => ({ ...row, total_amount: roundCurrency(row.total_amount) }));
  return buildFact("high_value_edited_bills", "Sales History", range.label, rows, { count: rows.length });
};

const getCollectionSummary = async (pool, branchId, range) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT sp.payment_mode, SUM(sp.amount) AS amount
    FROM sale_payments sp
    JOIN sales s ON s.id = sp.sale_id
    WHERE s.sale_date BETWEEN $1 AND $2
      AND COALESCE(s.sale_status, 'COMPLETED') <> 'CANCELLED'
      AND sp.payment_mode IS DISTINCT FROM 'CREDIT'
      AND s.branch_id = $3
    GROUP BY sp.payment_mode
  `, [range.dateFrom, range.dateTo, branch]);
  const customerPayments = await pool.query(`
    SELECT payment_mode, SUM(payment_amount) AS amount
    FROM customer_payments
    WHERE payment_date BETWEEN $1 AND $2 AND cancelled IS DISTINCT FROM TRUE
      AND branch_id = $3
      -- A set-off against the same firm's supplier account collected no money.
      AND payment_mode IS DISTINCT FROM 'SET_OFF'
    GROUP BY payment_mode
  `, [range.dateFrom, range.dateTo, branch]);
  const rows = [...result.rows, ...customerPayments.rows].map((row) => ({ ...row, amount: roundCurrency(row.amount) }));
  return buildFact("collection_summary", "Payments", range.label, rows, {
    cash: roundCurrency(rows.filter((row) => row.payment_mode === "CASH").reduce((sum, row) => sum + row.amount, 0)),
    upi: roundCurrency(rows.filter((row) => row.payment_mode === "UPI").reduce((sum, row) => sum + row.amount, 0)),
    card: roundCurrency(rows.filter((row) => ["CARD", "BANK_TRANSFER"].includes(row.payment_mode)).reduce((sum, row) => sum + row.amount, 0)),
  });
};

/**
 * The key `facts` carries once the condition behind an alert has gone away -- written only by
 * `resolveClearedCustomerOverdueAlerts` and `resolveClearedAlerts`.
 *
 * It is what separates "the owner resolved this" from "this stopped being true". A resolved alert
 * stays resolved while its condition holds, because the owner said so and a rule re-firing every
 * briefing must not overrule him. Once the condition has cleared and then comes back -- a customer
 * paid up and is late again -- that is a new event, and the alert reopens.
 */
const ALERT_CONDITION_CLEARED_KEY = "condition_cleared_at";

const upsertAlert = async (pool, branchId, alert) => {
  const branch = requireBranchScope(branchId);
  await pool.query(`
    INSERT INTO ai_alerts (company_id, branch_id, dedup_key, alert_type, severity, source_module, linked_entity_type, linked_entity_id, title, message, facts, detected_at, updated_at)
    VALUES (NULL, $10, $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT (dedup_key)
    DO UPDATE SET
      alert_type = EXCLUDED.alert_type,
      severity = EXCLUDED.severity,
      title = EXCLUDED.title,
      message = EXCLUDED.message,
      facts = EXCLUDED.facts,
      status = CASE WHEN ai_alerts.status = 'RESOLVED' THEN 'OPEN' ELSE ai_alerts.status END,
      detected_at = CASE WHEN ai_alerts.status = 'RESOLVED' THEN CURRENT_TIMESTAMP ELSE ai_alerts.detected_at END,
      resolved_at = CASE WHEN ai_alerts.status = 'RESOLVED' THEN NULL ELSE ai_alerts.resolved_at END,
      resolved_by = CASE WHEN ai_alerts.status = 'RESOLVED' THEN NULL ELSE ai_alerts.resolved_by END,
      acknowledged_at = CASE WHEN ai_alerts.status = 'RESOLVED' THEN NULL ELSE ai_alerts.acknowledged_at END,
      acknowledged_by = CASE WHEN ai_alerts.status = 'RESOLVED' THEN NULL ELSE ai_alerts.acknowledged_by END,
      snoozed_until = CASE WHEN ai_alerts.status = 'RESOLVED' THEN NULL ELSE ai_alerts.snoozed_until END,
      updated_at = CURRENT_TIMESTAMP
    WHERE ai_alerts.status <> 'RESOLVED'
      OR ai_alerts.facts ->> '${ALERT_CONDITION_CLEARED_KEY}' IS NOT NULL
  `, [
    alert.dedupKey,
    alert.type,
    alert.severity,
    alert.sourceModule,
    alert.entityType,
    String(alert.entityId || ""),
    alert.title,
    alert.message,
    JSON.stringify(alert.facts || {}),
    branch,
  ]);
};

/**
 * Close the overdue alerts of customers who are no longer overdue, and mark them so they reopen if
 * the customer falls behind again.
 *
 * Nothing used to do this: a customer who paid in full kept his "payment overdue" alert open until
 * somebody resolved it by hand, and a resolved alert never came back when he was late again.
 *
 * `stillOverdueKeys` must be the **whole** overdue set, read without a row limit -- a customer left
 * out of it is treated as having paid. It is only ever called after that read succeeded, so a
 * failed read raises rather than resolving everything. Rows the owner resolved himself are not
 * touched except to carry the marker; `resolved_at` keeps his time.
 */
const resolveClearedCustomerOverdueAlerts = async (pool, branchId, stillOverdueKeys) => {
  const branch = requireBranchScope(branchId);
  await pool.query(`
    UPDATE ai_alerts
    SET status = 'RESOLVED',
        resolved_at = CASE WHEN status = 'RESOLVED' THEN resolved_at ELSE CURRENT_TIMESTAMP END,
        facts = facts || jsonb_build_object('${ALERT_CONDITION_CLEARED_KEY}', CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP
    WHERE branch_id = $1
      AND alert_type = 'CUSTOMER_PAYMENT_OVERDUE'
      AND facts ->> '${ALERT_CONDITION_CLEARED_KEY}' IS NULL
      AND NOT (dedup_key = ANY($2::text[]))
  `, [branch, stillOverdueKeys]);
};

/**
 * The same close-and-mark as `resolveClearedCustomerOverdueAlerts`, for the alert types whose rule
 * reads its whole live set: stock under minimum and purchase bills pending too long.
 *
 * Without it a `ZERO_STOCK` alert stayed open after the fruit was restocked, so the bell kept
 * saying "out of stock", and a dismissed reminder was never forgotten -- the frontend forgets a
 * dismissal once the alert stops being live -- so the next run-out did not ring. `stillLiveKeys`
 * must be the whole set, read without a limit, for the reason given above.
 */
const resolveClearedAlerts = async (pool, branchId, alertTypes, stillLiveKeys) => {
  const branch = requireBranchScope(branchId);
  await pool.query(`
    UPDATE ai_alerts
    SET status = 'RESOLVED',
        resolved_at = CASE WHEN status = 'RESOLVED' THEN resolved_at ELSE CURRENT_TIMESTAMP END,
        facts = facts || jsonb_build_object('${ALERT_CONDITION_CLEARED_KEY}', CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP
    WHERE branch_id = $1
      AND alert_type = ANY($2::text[])
      AND facts ->> '${ALERT_CONDITION_CLEARED_KEY}' IS NULL
      AND NOT (dedup_key = ANY($3::text[]))
  `, [branch, alertTypes, stillLiveKeys]);
};

const STOCK_ALERT_TYPES = ["LOW_STOCK", "ZERO_STOCK"];
const PURCHASE_PENDING_ALERT_TYPES = ["PURCHASE_BILL_PENDING"];
const lowStockAlertKey = (branchId, row) => `low-stock:${branchId}:${row.id}`;
const purchasePendingAlertKey = (branchId, row) => `purchase-pending:${branchId}:${row.id}`;

const customerOverdueAlertKey = (branchId, row) => `customer-overdue:${branchId}:${row.customer_id || row.customer_name}`;

const runAlertRules = async (pool, branchId, settings) => {
  const [customerOutstanding, pendingPurchases, lowStock] = await Promise.all([
    // Every debtor, not the fact's top fifty: a customer missing from this list is resolved below.
    getCustomerOutstandingRows(pool, branchId, settings),
    // Whole sets, not the facts' fifty: anything missing from them is resolved below.
    getPendingPurchaseBills(pool, branchId, { limit: null }),
    getLowStockProducts(pool, branchId, { limit: null }),
  ]);
  const overdueCustomers = customerOutstanding.rows.filter((item) => OVERDUE_DUE_STATUSES.includes(item.due_status));
  for (const row of overdueCustomers) {
    await upsertAlert(pool, branchId, {
      dedupKey: customerOverdueAlertKey(branchId, row),
      type: "CUSTOMER_PAYMENT_OVERDUE",
      severity: severityFromRisk(row.risk_classification),
      sourceModule: "Accounts",
      entityType: "customer",
      entityId: row.customer_id,
      title: `${row.customer_name} payment overdue`,
      message: `${row.customer_name} has outstanding ${row.outstanding_amount} from ${row.oldest_due_date || "no due date"}.`,
      facts: row,
    });
  }
  await resolveClearedCustomerOverdueAlerts(pool, branchId, overdueCustomers.map((row) => customerOverdueAlertKey(branchId, row)));
  const overduePurchases = pendingPurchases.rows.filter((item) => Number(item.pending_days || 0) >= settings.thresholds.purchaseBillPendingDays);
  for (const row of overduePurchases) {
    await upsertAlert(pool, branchId, {
      dedupKey: purchasePendingAlertKey(branchId, row),
      type: "PURCHASE_BILL_PENDING",
      severity: "ATTENTION",
      sourceModule: "Pending Bills",
      entityType: "purchase",
      entityId: row.id,
      title: `Purchase bill pending for ${row.supplier_name}`,
      message: `Purchase #${row.id} is pending for ${row.pending_days} days.`,
      facts: row,
    });
  }
  await resolveClearedAlerts(pool, branchId, PURCHASE_PENDING_ALERT_TYPES, overduePurchases.map((row) => purchasePendingAlertKey(branchId, row)));
  for (const row of lowStock.rows) {
    await upsertAlert(pool, branchId, {
      dedupKey: lowStockAlertKey(branchId, row),
      type: Number(row.available_stock || 0) <= 0 ? "ZERO_STOCK" : "LOW_STOCK",
      severity: row.severity,
      sourceModule: "Inventory Lots",
      entityType: "product",
      entityId: row.id,
      title: `${row.product_name} stock needs attention`,
      message: `${row.product_name} has ${row.available_stock} ${row.unit || ""} available against minimum ${row.minimum_stock}.`,
      facts: row,
    });
  }
  await resolveClearedAlerts(pool, branchId, STOCK_ALERT_TYPES, lowStock.rows.map((row) => lowStockAlertKey(branchId, row)));
};

/**
 * The tables a status change may be applied to. Named here rather than taken from a request, since
 * the table goes into the statement text; nothing outside this file may choose it.
 */
const STATUS_CHANGE_TABLES = new Set(["ai_alerts", "ai_reminders"]);

/**
 * Acknowledge, snooze or resolve one alert or reminder.
 *
 * ## Two bugs this replaces
 *
 * The two `PATCH` handlers each picked one of three SQL strings into a variable and then bound the
 * same four values to all of them. Only the `SNOOZE` string referenced `$4`, so `ACKNOWLEDGE` and
 * `RESOLVE` sent Postgres four parameters for a statement naming three: `bind message supplies 4
 * parameters, but prepared statement requires 3`, a 500 every time anyone tried to acknowledge or
 * resolve anything. `queryArity.test.js` could not see it — it reads string literals handed to
 * `pool.query`, and these were handed a variable — which is why the statement and its values are
 * built together here, as one object that cannot disagree with itself.
 *
 * The second bug was tenancy: `WHERE id = $1` alone let a signed-in user of one branch acknowledge
 * or resolve another branch's alerts. The ids are sequential, so that needed no guesswork. The
 * branch predicate makes a cross-branch id match nothing, which the caller sees as "not found"
 * rather than as a silent success.
 */
const buildStatusChange = ({ table, action, id, branchId, userId, ownerNotes, snoozedUntil, dueAt }) => {
  if (!STATUS_CHANGE_TABLES.has(table)) throw new Error(`FROST_UNKNOWN_STATUS_TABLE: ${table}`);
  if (action === "SET_DUE_DATE") {
    // Only reminders have a due date. An alert is raised by a rule and cleared by the condition
    // going away; there is no date on the row and no column to write, so this is refused rather
    // than allowed to fail against Postgres as a 500 that reads like a broken button.
    if (table !== "ai_reminders") return null;
    // Setting a date on a reminder that is asleep has to wake it, or the button does nothing the
    // owner can see: `getReminders` hides a reminder until its snooze runs out, so a date set on a
    // snoozed row would be stored correctly and still leave the panel unchanged, which is
    // indistinguishable from a failed save.
    return {
      text: `UPDATE ai_reminders
        SET due_at = $2::timestamp,
            status = CASE WHEN status = 'SNOOZED' THEN 'OPEN' ELSE status END,
            snoozed_until = CASE WHEN status = 'SNOOZED' THEN NULL ELSE snoozed_until END,
            owner_notes = COALESCE(NULLIF($3, ''), owner_notes),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND branch_id = $4
        RETURNING *`,
      values: [id, dueAt || null, ownerNotes, branchId],
    };
  }
  if (action === "ACKNOWLEDGE") {
    return {
      text: `UPDATE ${table} SET status = 'ACKNOWLEDGED', acknowledged_by = $2, acknowledged_at = CURRENT_TIMESTAMP, owner_notes = COALESCE(NULLIF($3, ''), owner_notes), updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND branch_id = $4 RETURNING *`,
      values: [id, userId, ownerNotes, branchId],
    };
  }
  if (action === "SNOOZE") {
    return {
      text: `UPDATE ${table} SET status = 'SNOOZED', snoozed_until = COALESCE($3::timestamp, CURRENT_TIMESTAMP + INTERVAL '1 day'), owner_notes = COALESCE(NULLIF($2, ''), owner_notes), updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND branch_id = $4 RETURNING *`,
      values: [id, ownerNotes, snoozedUntil, branchId],
    };
  }
  if (action === "RESOLVE") {
    return {
      text: `UPDATE ${table} SET status = 'RESOLVED', resolved_by = $2, resolved_at = CURRENT_TIMESTAMP, owner_notes = COALESCE(NULLIF($3, ''), owner_notes), updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND branch_id = $4 RETURNING *`,
      values: [id, userId, ownerNotes, branchId],
    };
  }
  return null;
};

const getStoredAlerts = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT *
    FROM ai_alerts
    WHERE status <> 'RESOLVED'
      AND (snoozed_until IS NULL OR snoozed_until <= CURRENT_TIMESTAMP)
      AND branch_id = $1
    ORDER BY CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'ATTENTION' THEN 3 ELSE 4 END, detected_at DESC
    LIMIT 100
  `, [branch]);
  return result.rows;
};

const getReminders = async (pool, branchId) => {
  const branch = requireBranchScope(branchId);
  const result = await pool.query(`
    SELECT *
    FROM ai_reminders
    WHERE status <> 'RESOLVED'
      AND branch_id = $1
    ORDER BY due_at NULLS LAST, CASE priority WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'ATTENTION' THEN 3 ELSE 4 END, id DESC
    LIMIT 100
  `, [branch]);
  // The stored day, not the server's reading of it -- see `reminderDueAtWallClock`. Without this a
  // backend in India shows every dated reminder one day early.
  return result.rows.map((row) => ({ ...row, due_at: reminderDueAtWallClock(row.due_at) }));
};

const emptyBriefingFact = (type, sourceModule, periodLabel, summary = {}, error = "") => buildFact(
  type,
  sourceModule,
  periodLabel,
  [],
  { ...summary, unavailable: Boolean(error), error }
);

/**
 * A summary whose read failed: every figure becomes `null`, never `0`.
 *
 * The fallback summaries are written with zeros so their shape is visible, and those zeros used to
 * ship beside `unavailable: true`. Any screen that read the figure before the flag -- the briefing
 * cards, the insight tiles -- then showed "Outstanding Receivables ₹0" for a query that had failed.
 * An error must never render as zero; a null cannot be formatted into a rupee amount by accident.
 */
const unavailableSummary = (summary = {}, error = "") => ({
  ...Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, typeof value === "number" ? null : value])),
  unavailable: true,
  error,
});

const safeBriefingFact = async (label, fallback, producer) => {
  try {
    return await producer();
  } catch (error) {
    console.warn("FROST briefing fact unavailable", { label, message: error.message });
    return { ...fallback, summary: unavailableSummary(fallback.summary || {}, error.message) };
  }
};

const buildDailyBriefing = async (pool, branchId, settings, range) => {
  await runAlertRules(pool, branchId, settings).catch((error) => {
    console.warn("FROST alert rules skipped during briefing", error.message);
  });
  const [sales, collections, customerOutstanding, supplierOutstanding, pendingPurchases, lowStock, waste, expiringLots, salesRanking, alerts] = await Promise.all([
    safeBriefingFact("sales", emptyBriefingFact("daily_sales_summary", "POS Billing", range.label, { billCount: 0, totalSales: 0, estimatedGrossProfit: 0, discountAmount: 0 }), () => getDailySalesSummary(pool, branchId, range)),
    safeBriefingFact("collections", emptyBriefingFact("collection_summary", "Payments", range.label, { totalCollected: 0, count: 0 }), () => getCollectionSummary(pool, branchId, range)),
    safeBriefingFact("customerOutstanding", emptyBriefingFact("customer_outstanding", "Accounts", "Current branch", { totalOutstanding: 0, count: 0 }), () => getCustomerOutstanding(pool, branchId, settings)),
    safeBriefingFact("supplierOutstanding", emptyBriefingFact("supplier_outstanding", "Accounts", "Current branch", { totalOutstanding: 0, count: 0 }), () => getSupplierOutstanding(pool, branchId)),
    safeBriefingFact("pendingPurchases", emptyBriefingFact("pending_purchase_bills", "Purchases", "Pending bills", { count: 0, estimatedValue: 0 }), () => getPendingPurchaseBills(pool, branchId)),
    safeBriefingFact("lowStock", emptyBriefingFact("low_stock_products", "Inventory Lots", "Current stock", { count: 0 }), () => getLowStockProducts(pool, branchId)),
    safeBriefingFact("waste", emptyBriefingFact("waste_summary", "Waste", range.label, { totalWasteCost: 0 }), () => getWasteSummary(pool, branchId, range)),
    safeBriefingFact("expiringLots", emptyBriefingFact("inventory_nearing_expiry", "Inventory Lots", "Aging lots", { count: 0 }), () => getInventoryNearingExpiry(pool, branchId, settings)),
    safeBriefingFact("salesRanking", emptyBriefingFact("product_sales_ranking", "Sales History", range.label, { highestSelling: [], lowestSelling: [] }), () => getProductSalesRanking(pool, branchId, range)),
    getStoredAlerts(pool, branchId).catch((error) => {
      console.warn("FROST stored alerts unavailable during briefing", error.message);
      return [];
    }),
  ]);
  const recommendations = [];
  if (alerts.some((alert) => alert.severity === "CRITICAL")) recommendations.push("Review critical alerts before new credit sales.");
  if (pendingPurchases.rows.length) recommendations.push("Complete oldest pending purchase bills so stock costing stays final.");
  if (lowStock.rows.length) recommendations.push("Reorder or transfer low-stock products before POS demand is affected.");
  if (expiringLots.rows.length) recommendations.push("Review aging fruit lots and move near-expiry stock before wastage increases.");
  if (!recommendations.length) recommendations.push("No urgent deterministic action found for this period.");
  const insightCards = [
    {
      id: "revenue",
      priority: "Information",
      title: "Revenue",
      value: sales.summary.totalSales,
      unavailable: Boolean(sales.summary.unavailable),
      sourceModule: "POS Billing",
      actions: ["View"],
    },
    {
      id: "receivables",
      priority: customerOutstanding.summary.totalOutstanding > 0 ? "Warning" : "Information",
      title: "Outstanding Receivables",
      value: customerOutstanding.summary.totalOutstanding,
      unavailable: Boolean(customerOutstanding.summary.unavailable),
      sourceModule: "Accounts",
      actions: ["View", "Open Ledger", "Remind"],
    },
    {
      id: "low-stock",
      priority: lowStock.summary.count > 0 ? "Critical" : "Information",
      title: "Low Stock",
      value: lowStock.summary.count,
      unavailable: Boolean(lowStock.summary.unavailable),
      sourceModule: "Inventory Lots",
      actions: ["View", "Purchase", "Ignore"],
    },
    {
      id: "expiry",
      priority: expiringLots.summary.count > 0 ? "Warning" : "Information",
      title: "Inventory Nearing Expiry",
      value: expiringLots.summary.count,
      unavailable: Boolean(expiringLots.summary.unavailable),
      sourceModule: "Inventory Lots",
      actions: ["View", "Purchase", "Ignore"],
    },
    {
      id: "waste",
      priority: waste.summary.totalWasteCost > 0 ? "Warning" : "Information",
      title: "High Waste",
      value: waste.summary.totalWasteCost,
      unavailable: Boolean(waste.summary.unavailable),
      sourceModule: "Waste",
      actions: ["View", "Ignore"],
    },
    {
      id: "opportunity",
      priority: "Opportunity",
      title: "Best Selling Fruits",
      value: salesRanking.summary.highestSelling?.[0]?.product_name || "No sales yet",
      sourceModule: "Sales History",
      actions: ["View", "Purchase"],
    },
  ];
  return {
    period: range,
    cards: {
      sales: sales.summary,
      collections: collections.summary,
      customerOutstanding: customerOutstanding.summary,
      supplierOutstanding: supplierOutstanding.summary,
      pendingPurchases: pendingPurchases.summary,
      lowStock: lowStock.summary,
      waste: waste.summary,
      expiringLots: expiringLots.summary,
      highestSelling: salesRanking.summary.highestSelling || [],
      lowestSelling: salesRanking.summary.lowestSelling || [],
    },
    insightCards,
    alerts: alerts.slice(0, 8),
    recommendations: recommendations.slice(0, 3),
    sourceModules: ["POS Billing", "Payments", "Accounts", "Purchases", "Inventory Lots", "Waste", "Sales History", "AI Alerts"],
  };
};

const classifyQuestion = (question) => {
  const text = question.toLowerCase();
  if (text.includes("overdue") || text.includes("oldest outstanding") || text.includes("customer payment")) return "CUSTOMER_OUTSTANDING";
  if (text.includes("supplier") || text.includes("purchase bill") || text.includes("pending purchase")) return "SUPPLIER_PURCHASE";
  if (text.includes("low stock") || text.includes("run out") || text.includes("waste")) return "INVENTORY";
  if (text.includes("margin") || text.includes("profit") || text.includes("sales") || text.includes("expense") || text.includes("collection")) return "FINANCIAL";
  return "ATTENTION";
};

const factsForQuestion = async (pool, branchId, classification, settings, range) => {
  if (classification === "CUSTOMER_OUTSTANDING") return [await getCustomerOutstanding(pool, branchId, settings), await getOverdueCustomerInvoices(pool, branchId, settings)];
  if (classification === "SUPPLIER_PURCHASE") return [await getSupplierOutstanding(pool, branchId), await getPendingPurchaseBills(pool, branchId)];
  if (classification === "INVENTORY") return [await getLowStockProducts(pool, branchId), await getStockRunoutForecast(pool, branchId), await getWasteSummary(pool, branchId, range)];
  if (classification === "FINANCIAL") return [
    await getDailySalesSummary(pool, branchId, range),
    await getGrossProfitSummary(pool, branchId, range),
    await getExpenseSummary(pool, branchId, range),
    await getProductMarginSummary(pool, branchId, range),
    await getHighValueEditedBills(pool, branchId, settings, range),
    await getCollectionSummary(pool, branchId, range),
  ];
  return [
    await getCustomerOutstanding(pool, branchId, settings),
    await getPendingPurchaseBills(pool, branchId),
    await getLowStockProducts(pool, branchId),
    await getDailySalesSummary(pool, branchId, range),
  ];
};

// The two answers that read no books: a greeting, and a question FROST did not recognise. Neither
// has a period, a source list or a figure, and neither is handed to the local model -- with no facts
// the grounding check cannot fail, which is exactly where an invented figure would come from.
const FACTLESS_INTENTS = ["SMALL_TALK", "UNCLEAR", "REMINDER_CREATE"];

const factsForBusinessIntent = async (pool, branchId, intent, settings, range, question = "") => {
  // A greeting reads no books at all. Fetching six queries to answer "hi there" is both the wrong
  // answer and six needless round trips to the cloud.
  if (FACTLESS_INTENTS.includes(intent)) return [];
  if (intent === "CASH_DRAWER") return [await getCashDrawerSummary(pool, branchId, range), await getCollectionSummary(pool, branchId, range)];
  if (intent === "PURCHASE_PLANNING") return [await getPurchaseRecommendationFact(pool, branchId), await getLowStockProducts(pool, branchId), await getSupplierOutstanding(pool, branchId)];
  if (intent === "SALE_RATE_REVIEW") return [await getSaleRateReviewFact(pool, branchId), await getProfitAdvisorRows(pool, branchId).then((rows) => buildFact("profit_advisor", "Profit Advisor", "Last 30 days", rows, { count: rows.length }))];
  if (intent === "LOSS_REVIEW") return [await getExpenseSummary(pool, branchId, range), await getWasteSummary(pool, branchId, range), await getProfitAdvisorRows(pool, branchId).then((rows) => buildFact("margin_risks", "Profit Advisor", "Last 30 days", rows.filter((item) => Number(item.estimated_gross_margin || 0) < 10 || Number(item.recent_waste || 0) > 0), { count: rows.length }))];
  if (intent === "PROFIT_RANKING") return [await getProductSalesRanking(pool, branchId, { ...range, label: range.label || "Selected period" }), await getProductMarginSummary(pool, branchId, range)];
  if (intent === "PAYMENTS") return [await getCustomerOutstanding(pool, branchId, settings), await getSupplierOutstanding(pool, branchId), await getPendingPurchaseBills(pool, branchId)];
  if (intent === "CUSTOMER_ACTIVITY") return [await getCustomerActivitySummary(pool, branchId), await getCustomerOutstanding(pool, branchId, settings)];
  if (intent === "INVENTORY_EXPIRY") return [await getInventoryNearingExpiry(pool, branchId, settings), await getLowStockProducts(pool, branchId)];
  if (intent === "SUPPLIER_MARGIN") return [await getSupplierMarginSummary(pool, branchId, range), await getSupplierOutstanding(pool, branchId)];
  if (intent === "STOCK_SOLD") return [await getStockSoldByProduct(pool, branchId, range, question)];
  if (intent === "SALES_FINANCE") {
    // "kinnow kitna bika" names a product: how much of it sold leads the answer.
    const sold = await getStockSoldByProduct(pool, branchId, range, question);
    const named = sold.summary.askedForProduct ? [sold] : [];
    return [...named, await getDailySalesSummary(pool, branchId, range), await getGrossProfitSummary(pool, branchId, range), await getExpenseSummary(pool, branchId, range), await getCollectionSummary(pool, branchId, range), await getProductSalesRanking(pool, branchId, range)];
  }
  if (intent === "INVENTORY") return [await getLowStockProducts(pool, branchId), await getInventoryNearingExpiry(pool, branchId, settings), await getWasteSummary(pool, branchId, range), await getProductSalesRanking(pool, branchId, range)];
  return [await getDailySalesSummary(pool, branchId, range), await getCustomerOutstanding(pool, branchId, settings), await getSupplierOutstanding(pool, branchId), await getLowStockProducts(pool, branchId), await getInventoryNearingExpiry(pool, branchId, settings), await getProductSalesRanking(pool, branchId, range)];
};

const auditQuestion = async ({ pool, branchId, user, deviceId, question, classification, range, facts, answer, sessionId = null }) => {
  const branch = requireBranchScope(branchId);
  const conversation = await pool.query(`
    INSERT INTO ai_conversations (company_id, branch_id, user_id, device_id, question, classification, period_label, session_id)
    VALUES (NULL, $1, $2, $3, $4, $5, $6, $7)
    RETURNING id
  `, [branch, user.id, deviceId || "", question, classification, range.label, sessionId]);
  const conversationId = conversation.rows[0].id;
  await pool.query("INSERT INTO ai_messages (conversation_id, role, content) VALUES ($1, 'user', $2)", [conversationId, question]);
  await pool.query("INSERT INTO ai_messages (conversation_id, role, content, facts_used) VALUES ($1, 'assistant', $2, $3::jsonb)", [conversationId, answer, JSON.stringify(facts)]);
  for (const fact of facts) {
    await pool.query(`
      INSERT INTO ai_fact_snapshots (conversation_id, fact_type, source_module, period_label, facts)
      VALUES ($1, $2, $3, $4, $5::jsonb)
    `, [conversationId, fact.type, fact.sourceModule, fact.periodLabel, JSON.stringify(fact)]);
  }
  await pool.query(`
    INSERT INTO ai_audit_log (company_id, branch_id, user_id, device_id, event_type, question, verified_facts, answer, approval_status)
    VALUES (NULL, $1, $2, $3, 'AI_QUERY', $4, $5::jsonb, $6, 'READ_ONLY')
  `, [branch, user.id, deviceId || "", question, JSON.stringify(facts), answer]);
  return conversationId;
};

const registerAiBusinessAssistantRoutes = ({ app, pool, getPermissionUser, getCanonicalIdentity, requireRateManager }) => {
  const frost = new FrostServiceLayer({ pool });

  app.get("/api/ai/frost/status", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const [settings, usage] = await Promise.all([frost.getSettings(), frost.getUsageSummary()]);
    return res.json({
      assistant: FROST_ASSISTANT_NAME,
      frost: settings.frost,
      engines: settings.engines,
      provider: settings.provider,
      providers: settings.providers,
      cache: settings.cache,
      usage,
    });
  });

  app.get("/api/ai/providers", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_settings_manage" });
    if (!user) return;
    return res.json({ assistant: FROST_ASSISTANT_NAME, providers: frost.getProviderOptions() });
  });

  app.get("/api/ai/suggested-questions", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ questions: SUGGESTED_QUESTIONS });
  });

  app.get("/api/ai/settings", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_settings_manage" });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const usage = await frost.getUsageSummary();
    return res.json({
      assistant: FROST_ASSISTANT_NAME,
      thresholds: settings.thresholds,
      frost: settings.frost,
      provider: settings.provider,
      providers: settings.providers,
      engines: settings.engines,
      cache: settings.cache,
      usage,
    });
  });

  app.put("/api/ai/settings", async (req, res) => {
    // A-4, again. `requireAiPermission` above was fixed to read `req.auth`, but these four writer
    // routes kept taking the actor from the body, and the app-wide substitution check
    // (`deviceSession.js:102-108`) compares only user_id, device_id, company_id and branch_id --
    // `updated_by` is on none of those lists. So a signed-in Cashier who sent
    // `{"updated_by": <owner id>}` and omitted `user_id` passed every check and wrote FROST's
    // settings as the Owner. `req.auth` is the only identity.
    const manager = await requireRateManager(req.auth.userId);
    if (!manager) return res.status(403).json({ message: "Only the Owner can manage FROST settings" });
    const thresholds = { ...DEFAULT_THRESHOLDS, ...(req.body.thresholds || {}) };
    const result = await frost.updateSettings({
      branchId: req.auth.branchId,
      thresholds,
      frostSettings: req.body.frost || {
        providerKey: req.body.provider_key || req.body.providerKey,
        model: req.body.model,
        enabled: req.body.ai_provider_enabled === true,
        streamingEnabled: req.body.streaming_enabled !== false,
        cacheEnabled: req.body.cache_enabled !== false,
        voicePrepared: true,
      },
      updatedBy: manager.id,
    });
    return res.json(result);
  });

  app.get("/api/ai/briefing", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const range = getRange(req.query);
    const briefing = await buildDailyBriefing(pool, req.auth.branchId, settings, range);
    return res.json(briefing);
  });

  app.get("/api/ai/alerts", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ alerts: await getStoredAlerts(pool, req.auth.branchId) });
  });

  app.patch("/api/ai/alerts/:id", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_reminder_manage", actionClass: "SAFE_PERSONAL_WRITE" });
    if (!user) return;
    const id = parsePositiveInteger(req.params.id);
    const action = cleanText(req.body.action).toUpperCase();
    const ownerNotes = cleanText(req.body.owner_notes);
    const branchId = parsePositiveInteger(req.auth.branchId);
    if (!branchId) return res.status(403).json({ code: "FROST_BRANCH_SCOPE_REQUIRED", message: "A verified branch is required to change an alert" });
    const statement = buildStatusChange({
      table: "ai_alerts",
      action,
      id,
      branchId,
      userId: user.id,
      ownerNotes,
      snoozedUntil: req.body.snoozed_until || null,
    });
    if (!id || !statement) return res.status(400).json({ message: "Valid alert id and action are required" });
    const result = await pool.query(statement.text, statement.values);
    // No row means the id belongs to another branch, or to nothing. Answering 200 with an empty
    // body — which is what `res.json(undefined)` did — told the screen the action had worked.
    if (!result.rows[0]) return res.status(404).json({ message: "Alert not found" });
    return res.json(result.rows[0]);
  });

  app.get("/api/ai/reminders", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ reminders: await getReminders(pool, req.auth.branchId) });
  });

  /**
   * Who to collect from and who to pay on one day, for the popup and the dues panel.
   *
   * **This route sends nothing.** It reads the ledger and the owner's own payment reminders and
   * returns them; asking a customer for money is still something the owner does himself.
   *
   * `date` is the caller's calendar day, because the laptop is in India and the server may not be:
   * for five and a half hours after midnight IST the server's day is still yesterday. It is bounded
   * to two days either side of the server's day and refused otherwise -- a wrong clock must not
   * quietly ask about another week.
   *
   * A failure is a 500 with a code, never an empty list. `collect: []` is the answer "nobody owes
   * you today", and a query that failed must not be able to say that.
   */
  app.get("/api/ai/payments-due", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const date = resolvePaymentsDueDate(req.query.date, toDateKey());
    if (!date) {
      return res.status(400).json({
        code: "FROST_PAYMENTS_DATE_INVALID",
        message: "Use a real date like 2026-09-23, within two days of today.",
      });
    }
    try {
      const inputs = await getPaymentsDueInputs(pool, req.auth.branchId);
      // How long money with no due date is owed before it is worth chasing. The counter's own
      // number (frontend/src/local/paymentsDue.js), clamped by `buildPaymentsDue` and defaulted
      // there -- a read-only report narrowed by the person reading it, over their own shop's data.
      return res.json(buildPaymentsDue({ date, ...inputs, owedAfterDays: req.query.owed_after_days }));
    } catch (error) {
      console.error("FROST payments-due could not be read", error.message);
      return res.status(500).json({
        code: "FROST_PAYMENTS_DUE_UNAVAILABLE",
        message: "Payments due could not be read just now. Nothing is known to be due or settled until it can.",
      });
    }
  });

  /**
   * The customers who owe money, each with a message the owner can read, edit and send himself.
   *
   * **This route sends nothing.** It reads the ledger and returns text. No WhatsApp call is made
   * here, none is queued, and nothing on the payload is a handle to one: `whatsapp_number_masked`
   * is masked, and the dialable number is not on the response at all. The owner sends from the
   * screen that already sends, one message at a time, after reading it.
   *
   * ## Why the number is masked when the panel might want to dial it
   *
   * `maskPhone` is the rule this file already applies to a customer's number
   * (`getCustomerOutstanding`), and the two reasons behind it both still hold here. FROST's door is
   * `ai_assistant_view`, and `FROST_DEFAULT_ROLES` is only the *fallback* -- a role granted that
   * permission explicitly from the role-permissions screen gets in without ever holding
   * `customer_accounts`, so an unmasked list here would hand every debtor's phone number to a role
   * the customer screen refuses. And a full contact list of everyone who owes the shop money is a
   * worse thing to leak in one response than any single figure on it.
   *
   * The cost is real and is not pretended away: a masked number cannot be dialled, so the panel
   * cannot offer "send" from this payload alone. That is the point rather than an oversight -- the
   * one ingredient a future caller would need to send automatically is the one ingredient that is
   * missing. `has_whatsapp_number` and `whatsapp_opt_in` carry everything the owner needs to be
   * *told* ("Ravi has no number on file", "Sita has opted out"), and the number itself lives one
   * screen away in Customers, where sending already happens and already requires `whatsapp_send`.
   */
  app.get("/api/ai/reminders/customer-dues", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const dues = await getCustomerDueReminders(pool, req.auth.branchId, settings);
    return res.json({
      ...dues,
      action_class: "READ_ONLY",
      approval_required: false,
      // Stated on the wire, not only in this comment, so a panel or a script reading the payload is
      // told the same thing the code says.
      delivery_policy: "FROST prepares the text only. No message is sent by this route; the owner reviews each message and sends it himself.",
    });
  });

  app.get("/api/ai/memory", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const memories = await getMemoryRows(pool, req.auth.branchId, req.query);
    return res.json({ memories });
  });

  app.post("/api/ai/memory/propose", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const draft = req.body.content ? { ...buildMemoryDraftFromText(req.body.content), ...req.body } : req.body;
    if (containsSensitiveMemory(`${draft.title || ""} ${draft.content || ""}`)) {
      return res.status(400).json({ message: "FROST memory cannot store secrets, API keys, passwords or payment credentials" });
    }
    const result = await pool.query(`
      INSERT INTO frost_memories (
        company_id, branch_id, memory_type, entity_type, entity_id, title, content,
        source_type, source_reference, confidence, approval_status, created_by
      )
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_OWNER_APPROVAL', $10)
      RETURNING *
    `, [
      requireBranchScope(req.auth.branchId),
      normalizeMemoryType(draft.memory_type),
      cleanText(draft.entity_type),
      cleanText(draft.entity_id),
      cleanText(draft.title || "FROST memory proposal"),
      cleanText(draft.content),
      cleanText(draft.source_type || "owner_statement"),
      cleanText(draft.source_reference || ""),
      Number(draft.confidence || 0.55),
      user.id,
    ]);
    await frost.audit({ branchId: req.auth.branchId, userId: user.id, deviceId: req.body.device_id || "", eventType: "FROST_MEMORY_PROPOSED", answer: "FROST memory proposed", suggestedAction: result.rows[0], approvalStatus: "PENDING_OWNER_APPROVAL" });
    return res.status(201).json(result.rows[0]);
  });

  app.post("/api/ai/memory/:id/approve", async (req, res) => {
    const manager = await requireRateManager(req.auth.userId);
    if (!manager) return res.status(403).json({ message: "Only the Owner can approve FROST memories" });
    const id = parsePositiveInteger(req.params.id);
    // The insert below scopes by branch; these three writers did not, so an id from another branch
    // was editable from here. A missing row must also refuse rather than return an empty body --
    // `res.json(undefined)` sends `` and the panel would have shown it as a silent success.
    const result = await pool.query(`
      UPDATE frost_memories
      SET approval_status = 'APPROVED', approved_by = $2, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND branch_id = $3
      RETURNING *
    `, [id, manager.id, requireBranchScope(req.auth.branchId)]);
    if (!result.rows[0]) return res.status(404).json({ code: "FROST_MEMORY_NOT_FOUND", message: "That FROST memory does not exist in this branch" });
    await frost.audit({ branchId: req.auth.branchId, userId: manager.id, eventType: "FROST_MEMORY_APPROVED", answer: "FROST memory approved", suggestedAction: result.rows[0], approvalStatus: "APPROVED" });
    return res.json(result.rows[0]);
  });

  app.patch("/api/ai/memory/:id", async (req, res) => {
    const manager = await requireRateManager(req.auth.userId);
    if (!manager) return res.status(403).json({ message: "Only the Owner can edit FROST memories" });
    const id = parsePositiveInteger(req.params.id);
    if (containsSensitiveMemory(`${req.body.title || ""} ${req.body.content || ""}`)) {
      return res.status(400).json({ message: "FROST memory cannot store secrets, API keys, passwords or payment credentials" });
    }
    const result = await pool.query(`
      UPDATE frost_memories
      SET memory_type = COALESCE($2, memory_type),
          entity_type = COALESCE($3, entity_type),
          entity_id = COALESCE($4, entity_id),
          title = COALESCE($5, title),
          content = COALESCE($6, content),
          confidence = COALESCE($7, confidence),
          is_active = COALESCE($8, is_active),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND branch_id = $9
      RETURNING *
    `, [
      id,
      req.body.memory_type ? normalizeMemoryType(req.body.memory_type) : null,
      req.body.entity_type === undefined ? null : cleanText(req.body.entity_type),
      req.body.entity_id === undefined ? null : cleanText(req.body.entity_id),
      req.body.title === undefined ? null : cleanText(req.body.title),
      req.body.content === undefined ? null : cleanText(req.body.content),
      req.body.confidence === undefined ? null : Number(req.body.confidence),
      req.body.is_active === undefined ? null : req.body.is_active === true,
      requireBranchScope(req.auth.branchId),
    ]);
    if (!result.rows[0]) return res.status(404).json({ code: "FROST_MEMORY_NOT_FOUND", message: "That FROST memory does not exist in this branch" });
    await frost.audit({ branchId: req.auth.branchId, userId: manager.id, eventType: "FROST_MEMORY_UPDATED", answer: "FROST memory updated", suggestedAction: result.rows[0] });
    return res.json(result.rows[0]);
  });

  app.delete("/api/ai/memory/:id", async (req, res) => {
    const manager = await requireRateManager(req.auth.userId);
    if (!manager) return res.status(403).json({ message: "Only the Owner can delete FROST memories" });
    const id = parsePositiveInteger(req.params.id);
    const result = await pool.query("DELETE FROM frost_memories WHERE id = $1 AND branch_id = $2 RETURNING *", [id, requireBranchScope(req.auth.branchId)]);
    await frost.audit({ branchId: req.auth.branchId, userId: manager.id, eventType: "FROST_MEMORY_DELETED", answer: "FROST memory deleted", suggestedAction: { id } });
    return res.json({ deleted: Boolean(result.rows[0]), memory: result.rows[0] || null });
  });

  app.get("/api/ai/predictions/inventory", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_inventory_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ predictions: await getInventoryPredictions(pool, req.auth.branchId) });
  });

  app.get("/api/ai/predictions/sales", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_financial_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ predictions: await getSalesPredictions(pool, req.auth.branchId) });
  });

  app.get("/api/ai/predictions/cashflow", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_financial_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    return res.json({ predictions: await getCashflowPredictions(pool, req.auth.branchId, settings) });
  });

  app.get("/api/ai/predictions/waste", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_inventory_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ predictions: await getWastePredictions(pool, req.auth.branchId) });
  });

  app.get("/api/ai/predictions", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const [inventory, sales, cashflow, waste] = await Promise.all([
      getInventoryPredictions(pool, req.auth.branchId),
      getSalesPredictions(pool, req.auth.branchId),
      getCashflowPredictions(pool, req.auth.branchId, settings),
      getWastePredictions(pool, req.auth.branchId),
    ]);
    return res.json({ predictions: { inventory, sales, cashflow, waste } });
  });

  app.get("/api/ai/profit-advisor", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_financial_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ recommendations: await getProfitAdvisorRows(pool, req.auth.branchId) });
  });

  app.get("/api/ai/profit-advisor/products/:id", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_financial_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const productId = parsePositiveInteger(req.params.id);
    const rows = await getProfitAdvisorRows(pool, req.auth.branchId);
    return res.json(rows.find((row) => Number(row.product_id) === Number(productId)) || null);
  });

  app.get("/api/ai/daily-plan", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const range = getRange(req.query);
    const [briefing, predictions, profit] = await Promise.all([
      buildDailyBriefing(pool, req.auth.branchId, settings, range),
      getInventoryPredictions(pool, req.auth.branchId),
      getProfitAdvisorRows(pool, req.auth.branchId),
    ]);
    return res.json({
      period: range,
      topPriorities: briefing.recommendations,
      overdueCollections: briefing.cards.customerOutstanding,
      supplierPaymentsDue: briefing.cards.supplierOutstanding,
      purchaseBills: briefing.cards.pendingPurchases,
      stockLikelyToRunOut: predictions.filter((item) => item.payload?.status === "READY" && item.payload?.daysUntilStockOut <= 7).slice(0, 5),
      saleRateReview: profit.filter((item) => item.proposed_action === "review sale rate").slice(0, 5),
      wasteReview: profit.filter((item) => item.proposed_action === "review waste cause").slice(0, 5),
      expectedCashRequirement: (await getCashflowPredictions(pool, req.auth.branchId, settings))[0],
      recommendedActions: ["Start with critical stock and overdue collections.", "Review margin risks before changing rates.", "Approve only the actions you want FROST to execute later."],
    });
  });

  const requireOwnerIntelligence = async (req, res) => requireAiPermission({
    req,
    res,
    getPermissionUser,
    permission: "ai_financial_insights",
    fallbackRoles: FROST_DEFAULT_ROLES,
  });

  app.get("/api/ai/intelligence/pricing", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    return res.json({ recommendations: await getDynamicPricingIntelligence(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/purchase-planner", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_inventory_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ recommendations: await getSmartPurchasePlanner(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/waste-prevention", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_inventory_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ lots: await getWastePreventionIntelligence(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/customers", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    return res.json({ customers: await getCustomerIntelligence(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/suppliers", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    return res.json({ suppliers: await getSupplierIntelligence(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/profit-optimizer", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    return res.json(await getProfitOptimizer(pool, req.auth.branchId));
  });

  app.get("/api/ai/intelligence/cashflow", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    return res.json({ predictions: await getCashFlowPredictor(pool, req.auth.branchId, settings), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/demand", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_inventory_insights", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    return res.json({ forecasts: await getDemandForecast(pool, req.auth.branchId), action_class: "READ_ONLY", approval_required: false });
  });

  app.get("/api/ai/intelligence/health", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    return res.json({ health: await getBusinessHealth(pool, req.auth.branchId, settings) });
  });

  app.get("/api/ai/intelligence/decision-center", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    return res.json(await getOwnerDecisionCenter(pool, req.auth.branchId, settings));
  });

  app.get("/api/ai/autonomous", async (req, res) => {
    const user = await requireOwnerIntelligence(req, res);
    if (!user) return;
    const settings = await getAiSettings(pool, frost);
    const [pricing, purchases, waste, customers, suppliers, profit, cashflow, demand, health] = await Promise.all([
      getDynamicPricingIntelligence(pool, req.auth.branchId),
      getSmartPurchasePlanner(pool, req.auth.branchId),
      getWastePreventionIntelligence(pool, req.auth.branchId),
      getCustomerIntelligence(pool, req.auth.branchId),
      getSupplierIntelligence(pool, req.auth.branchId),
      getProfitOptimizer(pool, req.auth.branchId),
      getCashFlowPredictor(pool, req.auth.branchId, settings),
      getDemandForecast(pool, req.auth.branchId),
      getBusinessHealth(pool, req.auth.branchId, settings),
    ]);
    const decisionCenter = buildOwnerDecisionCenterFromParts({ pricing, purchases, waste, customers, suppliers, profit, cashflow, demand, health });
    return res.json({
      pricing,
      purchases,
      waste,
      customers,
      suppliers,
      profit,
      cashflow,
      demand,
      health,
      decisionCenter,
      policy: "FROST never changes prices, creates purchases, sends messages, updates inventory or modifies financial data without owner approval.",
    });
  });

  app.post("/api/ai/reminders", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_reminder_manage", actionClass: "SAFE_PERSONAL_WRITE" });
    if (!user) return;
    const reminderType = cleanText(req.body.reminder_type || "OWNER_NOTE").toUpperCase();
    const entityType = cleanText(req.body.linked_entity_type || "manual");
    const entityId = cleanText(req.body.linked_entity_id || "");
    const dueAt = req.body.due_at || null;
    const title = cleanText(req.body.title || "AI reminder");
    // The title is part of an OWNER_NOTE's key -- see `buildReminderDedupKey` -- so two different
    // undated notes made on one day are two reminders, not one silently dropped.
    const dedupKey = buildReminderDedupKey({ reminderType, entityType, entityId, dueDate: dueAt || toDateKey(), title, branchId: req.auth.branchId });
    const result = await pool.query(`
      INSERT INTO ai_reminders (company_id, branch_id, dedup_key, reminder_type, priority, due_at, linked_entity_type, linked_entity_id, title, message, draft_message, owner_notes, created_by)
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (dedup_key)
      DO UPDATE SET updated_at = CURRENT_TIMESTAMP, owner_notes = COALESCE(EXCLUDED.owner_notes, ai_reminders.owner_notes)
      RETURNING *
    `, [
      requireBranchScope(req.auth.branchId),
      dedupKey,
      reminderType,
      cleanText(req.body.priority || "ATTENTION").toUpperCase(),
      dueAt,
      entityType,
      entityId,
      title,
      cleanText(req.body.message || "Follow up required"),
      cleanText(req.body.draft_message || ""),
      cleanText(req.body.owner_notes || ""),
      user.id,
    ]);
    return res.status(201).json(result.rows[0]);
  });

  app.patch("/api/ai/reminders/:id", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_reminder_manage", actionClass: "SAFE_PERSONAL_WRITE" });
    if (!user) return;
    const id = parsePositiveInteger(req.params.id);
    const action = cleanText(req.body.action).toUpperCase();
    const ownerNotes = cleanText(req.body.owner_notes);
    const branchId = parsePositiveInteger(req.auth.branchId);
    if (!branchId) return res.status(403).json({ code: "FROST_BRANCH_SCOPE_REQUIRED", message: "A verified branch is required to change a reminder" });
    // Checked here, in JavaScript, rather than left to the `::timestamp` cast. A date Postgres
    // cannot read comes back as a 500, which the panel shows as "something went wrong" -- a wrong
    // date is the owner's typo and deserves to be named as one.
    let dueAt = null;
    if (action === "SET_DUE_DATE") {
      dueAt = normalizeReminderDueAt(req.body.due_at);
      if (dueAt === undefined) {
        return res.status(400).json({ code: "FROST_REMINDER_DUE_DATE_INVALID", message: "That due date could not be read. Use a date like 2026-09-30." });
      }
    }
    const statement = buildStatusChange({
      table: "ai_reminders",
      action,
      id,
      branchId,
      userId: user.id,
      ownerNotes,
      snoozedUntil: req.body.snoozed_until || null,
      dueAt,
    });
    if (!id || !statement) return res.status(400).json({ message: "Valid reminder id and action are required" });
    const result = await pool.query(statement.text, statement.values);
    if (!result.rows[0]) return res.status(404).json({ message: "Reminder not found" });
    return res.json(result.rows[0]);
  });

  app.post("/api/ai/query", async (req, res) => {
    const question = cleanText(req.body.question);
    if (!question) return res.status(400).json({ message: "Question is required" });
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    // Which chat this question belongs to, if the panel said. A question with no chat is still
    // answered and still audited; it just does not appear in the sidebar.
    const chatSessionId = normalizeChatSessionId(req.body.session_id);
    const settings = await getAiSettings(pool, frost);
    const range = getRange(rangeQueryFor(question, req.body));
    const classification = classifyBusinessIntent(question);
    if (!(await enforceIntentPermission({ classification, user, getPermissionUser, res }))) return;
    const facts = await factsForBusinessIntent(pool, req.auth.branchId, classification, settings, range, question);
    // A dues question is answered per account -- "Ramesh owes you the most: ₹12,000" -- and the fact
    // holding those accounts joins the others before the cache key is built, so an answer is never
    // served against facts it was not written from.
    const dues = classification === "PAYMENTS" ? await answerDuesQuestion(pool, req.auth.branchId, question) : null;
    if (dues) facts.push(dues.fact);
    const providerKey = settings.provider?.key || "deterministic";
    const smallTalkKind = detectSmallTalk(question);
    // `answerFormat` is in the key so that changing how an answer is worded retires the entries
    // written by the old wording. Without it a thirty-minute cache serves the previous shape of
    // sentence back to the owner and the change reads as never deployed -- which is exactly what
    // happened on 22 Sep 2026.
    const cacheKey = frost.buildCacheKey({ engine: "conversation", question, facts, range, providerKey, answerFormat: ANSWER_FORMAT_VERSION, classification });
    const cached = settings.frost.cacheEnabled !== false ? await frost.getCache(cacheKey) : null;
    const cachedPayload = cached?.response_payload || null;
    const reminderTitle = classification === "REMINDER_CREATE" ? reminderTitleFrom(question) : "";
    // "kal", "agle hafte", "15 tarikh" -- when he said the reminder is for. Read from a reference
    // moment passed in rather than from a clock inside the parser, so the same question asked twice
    // a millisecond apart across midnight cannot resolve to two different days.
    const reminderDueDate = classification === "REMINDER_CREATE" ? detectReminderDueDate(question, new Date()) : "";
    // "xyz ko payment dena hai" about a supplier the books know becomes a PAY_SUPPLIER reminder
    // linked to him, so it pops up on the day with his balance beside it. Null -- and a plain owner
    // note -- whenever the account or the direction is anything less than certain.
    const reminderLink = classification === "REMINDER_CREATE" && reminderTitle
      ? await linkSpokenReminder(pool, req.auth.branchId, question, reminderTitle)
      : null;
    // No period prefix on a dues answer: a balance is not a period figure.
    const deterministicAnswer = dues
      ? dues.answer
      : buildDeterministicAnswer(classification, facts, range, smallTalkKind, reminderTitle);

    // The database has already answered. Everything from here is about *wording* -- and wording is
    // the only thing a model is allowed to contribute, which is why a failure at any step below
    // falls back to `deterministicAnswer` instead of failing the request. An assistant that goes
    // quiet when the local model is off is worse than one that answers plainly: the owner still
    // gets the right figures, and the notice says why the sentence reads the way it does.
    let answer = deterministicAnswer;
    let phrasedBy = null;
    let notice = null;

    if (cachedPayload?.answer) {
      // A cached answer was grounded when it was written. Re-checking a stored string against
      // freshly-read facts would fail on nothing worse than a changed figure.
      answer = cachedPayload.answer;
      phrasedBy = cachedPayload.phrased_by || null;
    } else if (settings.frost.enabled === true && providerKey === "ollama" && !FACTLESS_INTENTS.includes(classification)) {
      // Small talk is not phrased by the model. There are no facts to ground it against, so the
      // grounding check could never fail, and a 3B model asked to be friendly about a fruit shop is
      // exactly where an invented figure would come from.
      const phrased = await phraseWithOllama({
        baseUrl: settings.frost.baseUrl || settings.frost.base_url,
        model: settings.frost.model,
        question,
        facts,
        periodLabel: range.label,
        maxOutputTokens: settings.frost.maxOutputTokens,
      });
      if (phrased.error) {
        notice = describeOllamaFallback(phrased.error);
      } else if (!assertGroundedAnswer({ answer: phrased.answer, facts, allowedText: range.label })) {
        // The model stated a figure that is not in the books. This is the failure the whole
        // arrangement exists to catch, so it is audited by name rather than merely swallowed: a
        // model that does this often is one to stop using.
        notice = describeOllamaFallback("FROST_ANSWER_NOT_GROUNDED");
        await frost.audit({
          branchId: req.auth.branchId,
          userId: user.id,
          eventType: "FROST_ANSWER_NOT_GROUNDED",
          question,
          verifiedFacts: facts,
          answer: phrased.answer,
          suggestedAction: { providerKey, model: phrased.model },
        });
      } else {
        answer = phrased.answer;
        phrasedBy = phrased.model;
      }
    }
    const conversationId = await auditQuestion({
      branchId: req.auth.branchId,
      pool,
      user,
      deviceId: req.body.device_id || req.headers["x-device-id"],
      question,
      classification,
      range,
      facts,
      answer,
      sessionId: chatSessionId,
    });
    const usage = await frost.recordTokenUsage({
      conversationId,
      engine: "conversation",
      providerKey,
      model: settings.frost.model || "",
      inputPayload: { question, facts, range },
      outputText: answer,
    });
    if (!cachedPayload && settings.frost.cacheEnabled !== false) {
      await frost.setCache({
        cacheKey,
        engine: "conversation",
        providerKey,
        requestPayload: { question, facts, range },
        responsePayload: { answer, facts, period: range, phrased_by: phrasedBy },
      });
    }
    return res.json({
      assistant: FROST_ASSISTANT_NAME,
      conversation_id: conversationId,
      // What the panel should write to the reminders route, when the owner asked to be reminded.
      // This route does not write it: `/api/ai/query` is READ_ONLY and its own tests hold it to
      // that, and `POST /api/ai/reminders` already carries the permission check and the dedup key.
      // `due_at` is null when the question named no date, never today: a reminder quietly dated
      // today fires once, today, and is gone, while an undated one is still there for him to date.
      reminder_draft: classification === "REMINDER_CREATE" && reminderTitle
        ? { title: reminderTitle, due_at: reminderDueDate || null, ...(reminderLink || {}) }
        : null,
      // Echoed back as it was *stored*, not as it was sent. An id the column could not hold was
      // filed under no chat at all, and a panel told otherwise would keep sending follow-ups into
      // a thread that is not accumulating.
      session_id: chatSessionId,
      classification,
      // Null for a greeting. A period label under "Hello." is a filter the owner cannot act on, and
      // the panel prints it beside the source list it does not have either.
      period: FACTLESS_INTENTS.includes(classification) ? null : range,
      answer,
      // Null when FROST worded the figures itself. The panel shows the notice beside it, so a
      // plainly-worded answer never reads as a broken one.
      phrased_by: phrasedBy,
      notice,
      facts,
      provider: settings.provider,
      cached: Boolean(cachedPayload),
      usage,
      action_class: "READ_ONLY",
      approval_required: false,
      approval_required_for_writes: true,
    });
  });

  app.post("/api/ai/query/stream", async (req, res) => {
    const question = cleanText(req.body.question);
    if (!question) return res.status(400).json({ message: "Question is required" });
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const chatSessionId = normalizeChatSessionId(req.body.session_id);
    const classification = classifyBusinessIntent(question);
    // The gate runs before the SSE headers go out. Once this response is an event stream a 403
    // status can no longer be sent, and the refusal would reach the client as a stream that just
    // never explains itself.
    if (!(await enforceIntentPermission({ classification, user, getPermissionUser, res }))) return;
    const settings = await getAiSettings(pool, frost);
    const range = getRange(rangeQueryFor(question, req.body));
    const facts = await factsForBusinessIntent(pool, req.auth.branchId, classification, settings, range, question);
    // The same per-account dues answer as `/api/ai/query`, so the two routes cannot word one
    // question two ways.
    const dues = classification === "PAYMENTS" ? await answerDuesQuestion(pool, req.auth.branchId, question) : null;
    if (dues) facts.push(dues.fact);
    // Deterministic only, deliberately. This route is not called from the frontend, and the model
    // phrasing in `/api/ai/query` would be dead weight here. A grounding check would be worse than
    // dead weight: with nothing to phrase the answer it could never fail, and a guard that cannot
    // fail is the thing that was wrong with `assertGroundedAnswer` in the first place. If this
    // route is ever used, it needs the phrasing and the check together, not the check alone.
    const answer = dues ? dues.answer : buildDeterministicAnswer(
      classification,
      facts,
      range,
      detectSmallTalk(question),
      classification === "REMINDER_CREATE" ? reminderTitleFrom(question) : "",
    );
    // Everything that can refuse has now refused. Only past this line does the response become an
    // event stream, because after these headers a status code can no longer be set.
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const conversationId = await auditQuestion({
      branchId: req.auth.branchId,
      pool,
      user,
      deviceId: req.body.device_id || req.headers["x-device-id"],
      question,
      classification,
      range,
      facts,
      answer,
      sessionId: chatSessionId,
    });
    const usage = await frost.recordTokenUsage({
      conversationId,
      engine: "conversation",
      providerKey: settings.provider?.key || "deterministic",
      model: settings.frost.model || "",
      inputPayload: { question, facts, range },
      outputText: answer,
    });
    res.write(`event: meta\ndata: ${JSON.stringify({ assistant: FROST_ASSISTANT_NAME, conversation_id: conversationId, period: range, provider: settings.provider, usage })}\n\n`);
    for (const chunk of answer.match(/.{1,160}(\s|$)/g) || [answer]) {
      res.write(`event: delta\ndata: ${JSON.stringify({ text: chunk.trim() })}\n\n`);
    }
    res.write(`event: done\ndata: ${JSON.stringify({ done: true })}\n\n`);
    return res.end();
  });

  /**
   * The chat sidebar: one row per `session_id`, newest chat first.
   *
   * Scoped to the branch *and* to the person. Branch alone is not enough here, which is a weaker
   * rule than the rest of FROST needs and a stronger one than the rest of FROST applies: a sales
   * figure is the shop's, but a question is the asker's, and two Owners sharing a branch would
   * otherwise read each other's chats -- including the ones they only half asked.
   *
   * `session_id IS NULL` is excluded rather than collected under one heading. Every row written
   * before the column existed has no chat, and gathering them would produce a sidebar entry
   * containing months of unrelated questions that reads exactly like a conversation. They remain in
   * the audit trail, which is where they have always been and what they were written for.
   */
  app.get("/api/ai/conversations", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    // `req.auth.userId`, not `user.id`. They are the same number -- `getPermissionUser` was handed
    // the verified claim to find this row -- but the predicate that decides whose chats these are
    // reads from the token directly, so no later change to how the permission row is resolved can
    // quietly move it.
    const chats = await pool.query(`
      SELECT
        c.session_id,
        -- The first question asked, which is the only title anybody wrote. ARRAY_AGG with its own
        -- ORDER BY rather than a correlated subquery: one pass, and the tie-break on id keeps the
        -- title stable when two questions land inside the same timestamp.
        (ARRAY_AGG(c.question ORDER BY c.created_at ASC, c.id ASC))[1] AS title,
        MIN(c.created_at) AS started_at,
        MAX(c.created_at) AS last_at,
        COUNT(*)::int AS message_count
      FROM ai_conversations c
      WHERE c.branch_id = $1 AND c.user_id = $2 AND c.session_id IS NOT NULL
      GROUP BY c.session_id
      ORDER BY MAX(c.created_at) DESC
      LIMIT 30
    `, [requireBranchScope(req.auth.branchId), req.auth.userId]);
    return res.json({ chats: chats.rows });
  });

  /**
   * One chat reopened, oldest question first.
   *
   * The same two predicates as the list, for the same reason and with more at stake: this route
   * returns the questions and the answers in full, and the ids are caller-supplied strings that a
   * curious person could try. A chat belonging to another branch or another person is not
   * "forbidden" here, it is *absent* -- the predicates simply match nothing and the 404 below says
   * so, which tells a prober nothing they did not already know.
   *
   * The assistant message is a LEFT JOIN LATERAL, not an inner join. A question whose answer never
   * landed -- the local model down, the process restarted between the two inserts -- has an
   * `ai_conversations` row and no assistant `ai_messages` row, and an inner join would delete it
   * from the reopened chat. CLAUDE.md's rule is that a failure must never render as an absence; a
   * question the owner remembers asking, gone from the transcript with no trace, is that rule
   * broken in the place it is hardest to notice.
   */
  app.get("/api/ai/conversations/:session_id", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    // Normalised with the same function that decided what could be stored. An id too long to be in
    // the column cannot name a chat, so it is not-found rather than a query that cannot match.
    const sessionId = normalizeChatSessionId(req.params.session_id);
    const notFound = () => res.status(404).json({ message: "That FROST chat was not found." });
    if (!sessionId) return notFound();
    const result = await pool.query(`
      SELECT
        c.id,
        c.question,
        c.classification,
        c.period_label,
        c.created_at AS asked_at,
        m.content AS answer,
        m.facts_used AS facts,
        m.created_at AS answered_at
      FROM ai_conversations c
      LEFT JOIN LATERAL (
        SELECT a.content, a.facts_used, a.created_at
        FROM ai_messages a
        WHERE a.conversation_id = c.id AND a.role = 'assistant'
        ORDER BY a.created_at ASC, a.id ASC
        LIMIT 1
      ) m ON TRUE
      WHERE c.branch_id = $1 AND c.user_id = $2 AND c.session_id = $3
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 50
    `, [requireBranchScope(req.auth.branchId), req.auth.userId, sessionId]);
    if (!result.rows.length) return notFound();
    const exchanges = result.rows.map((row) => ({
      id: row.id,
      question: row.question,
      // Empty string, never null, and never a missing key. The panel prints this straight into the
      // thread, and an unanswered question has to read as an unanswered question rather than as
      // `undefined` or as nothing at all.
      answer: typeof row.answer === "string" ? row.answer : "",
      classification: row.classification,
      period_label: row.period_label,
      facts: Array.isArray(row.facts) ? row.facts : [],
      asked_at: row.asked_at,
      answered_at: row.answered_at || null,
    }));
    return res.json({ session_id: sessionId, title: exchanges[0].question, exchanges });
  });

  app.post("/api/ai/actions/propose", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES, actionClass: "BUSINESS_WRITE" });
    if (!user) return;
    const actionType = cleanText(req.body.action_type || req.body.action || "").toUpperCase().replace(/\s+/g, "_");
    if (!actionType) return res.status(400).json({ message: "Action type is required" });
    const proposal = await frost.createActionProposal({
      branchId: req.auth.branchId,
      conversationId: parsePositiveInteger(req.body.conversation_id),
      actionType,
      payload: req.body.payload || {},
      proposedBy: user.id,
    });
    return res.status(201).json({
      proposal,
      approval_required: proposal.approval_status === "PENDING_OWNER_APPROVAL",
      message: proposal.approval_status === "PENDING_OWNER_APPROVAL"
        ? "FROST has prepared this action for owner approval. Nothing was executed."
        : "FROST recorded this read-only action.",
    });
  });

  app.get("/api/ai/voice/status", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    const apiKeyConfigured = Boolean(String(process.env.OPENAI_API_KEY || "").trim());
    const provider = String(process.env.AI_PROVIDER || "openai").trim() || "openai";
    const model = String(process.env.AI_REALTIME_MODEL || process.env.AI_VOICE_MODEL || "gpt-realtime").trim();
    return res.json({
      configured: apiKeyConfigured,
      provider,
      status: apiKeyConfigured ? "Ready" : "Provider not configured",
      model: apiKeyConfigured ? model : "",
      supports_transcription: apiKeyConfigured,
      supports_speech: apiKeyConfigured,
      message: apiKeyConfigured
        ? "FROST Voice provider is configured. Test microphone and transcription in the installed app."
        : "Voice provider is not configured. Open Settings > Integrations > Voice.",
    });
  });

  app.post("/api/ai/voice/transcribe", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    if (!String(process.env.OPENAI_API_KEY || "").trim()) {
      return res.status(503).json({
        configured: false,
        code: "VOICE_PROVIDER_NOT_CONFIGURED",
        status: "Provider not configured",
        message: "Voice provider is not configured. Open Settings > Integrations > Voice.",
        text_fallback_available: true,
      });
    }
    return res.status(501).json({
      configured: true,
      code: "VOICE_TRANSCRIPTION_UPLOAD_NOT_IMPLEMENTED",
      status: "Error",
      message: "Server-side audio upload transcription is not enabled in this build. Use the installed app text fallback.",
      text_fallback_available: true,
    });
  });

  app.post("/api/ai/voice/speak", async (req, res) => {
    const user = await requireAiPermission({ req, res, getPermissionUser, getCanonicalIdentity, permission: "ai_assistant_view", fallbackRoles: FROST_DEFAULT_ROLES });
    if (!user) return;
    if (!String(process.env.OPENAI_API_KEY || "").trim()) {
      return res.status(503).json({
        configured: false,
        code: "VOICE_PROVIDER_NOT_CONFIGURED",
        status: "Provider not configured",
        message: "Voice provider is not configured. Open Settings > Integrations > Voice.",
        text_fallback_available: true,
      });
    }
    return res.status(501).json({
      configured: true,
      code: "VOICE_SPEECH_OUTPUT_NOT_IMPLEMENTED",
      status: "Error",
      message: "Server-side speech output is not enabled in this build. Use the installed app text answer.",
      text_fallback_available: true,
    });
  });
};

module.exports = {
  registerAiBusinessAssistantRoutes,
  // Exported so `frostLanguage.test.js` can assert that every period a question can name is a
  // period this function actually serves. A guard that cannot reach the thing it guards is the
  // shape of failure `assertGroundedAnswer` already cost this codebase once.
  getRange,
  buildFrostPolicy,
  normalizeRoleName,
  buildStatusChange,
  // Exported for `frostReminders.test.js`, which drives the dues panel against a scripted database
  // to prove the branch predicate and the prepared message rather than reading them out of source.
  getCustomerDueReminders,
  // Exported for `frostAccounts.test.js`, which drives them against a scripted database to prove
  // the branch predicate and the shape of what the pure layer is handed.
  getPaymentsDueInputs,
  answerDuesQuestion,
  OVERDUE_DUE_STATUSES,
  normalizeChatSessionId,
  CHAT_SESSION_ID_MAX_LENGTH,
  FROST_DEFAULT_ROLES,
  FINANCIAL_INTENTS,
  INVENTORY_INTENTS,
  getStockSoldByProduct,
  SUGGESTED_QUESTIONS,
  // Exported for the FROST tests that drive them against a scripted database.
  getCustomerOutstanding,
  getSupplierOutstanding,
  getSupplierBalanceRows,
  getLowStockProducts,
  getPendingPurchaseBills,
  runAlertRules,
  safeBriefingFact,
  emptyBriefingFact,
  SALE_CUSTOMER_MATCH_LATERAL_SQL,
  BRANCH_SCOPE_CUSTOMER_OPENING_BALANCE_SQL,
  branchCompanyAccountFilter,
};
