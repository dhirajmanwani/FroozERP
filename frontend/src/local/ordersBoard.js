/**
 * The Orders screen, decided here rather than in the component.
 *
 * `orderLifecycle.js` owns the rules — which move follows which, when a reservation lapses.
 * This turns those rules into what a person sees: which column an order sits in, which buttons it
 * offers, and what it must say about itself. Splitting them keeps the rules testable without a
 * browser and keeps the component free of judgement calls.
 *
 * The rule that shapes it: **an order must never present a button that will be refused.** Offering
 * "Send" on an order whose stock lapsed an hour ago, and only then explaining, teaches an operator
 * that the app's buttons are suggestions. Every action listed here is one the lifecycle will accept.
 */

import { canonicalInventoryId } from "./stockInventory.js";
import {
  ORDER_STATUS,
  RESERVATION_STATE,
  canTransition,
  nextStatuses,
  paymentBlocksSending,
  reservationState,
} from "./orderLifecycle.js";

export const ORDER_BOARD_COLUMNS = Object.freeze([
  { key: ORDER_STATUS.RECEIVED, label: "Received", hint: "Stock is set aside for these" },
  { key: ORDER_STATUS.PACKED, label: "Packed", hint: "Boxed and waiting to go out" },
  { key: ORDER_STATUS.SENT, label: "Sent", hint: "On its way, billed" },
]);

/** Actions offered per status, in the order a person works through them. */
const ACTION_LABELS = Object.freeze({
  [ORDER_STATUS.PACKED]: { label: "Mark packed", tone: "primary" },
  [ORDER_STATUS.SENT]: { label: "Send", tone: "primary", needsCarrier: true },
  [ORDER_STATUS.DELIVERED]: { label: "Mark delivered", tone: "primary" },
  [ORDER_STATUS.RECEIVED]: { label: "Back to received", tone: "quiet" },
  [ORDER_STATUS.CANCELLED]: { label: "Cancel order", tone: "danger", needsReason: true },
  [ORDER_STATUS.RETURNED]: { label: "Came back", tone: "danger" },
});

const money = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** What the customer was quoted, which is not necessarily today's counter rate. */
export const orderValue = (order) =>
  (Array.isArray(order?.items) ? order.items : []).reduce(
    (total, line) => total + money(line?.quantity) * money(line?.agreed_rate),
    0,
  );

/**
 * One order, ready to render.
 *
 * `warning` is the load-bearing field. A lapsed order looks exactly like a fresh one — same
 * customer, same lines, same column — and the only difference is that its fruit went back on the
 * shelf and may since have been sold to somebody else.
 */
export const presentOrder = (order, nowMs = Date.now()) => {
  // Whatever the row actually says, including nothing. Defaulting a missing status to RECEIVED
  // invents a fact about a corrupt row and presents it as a live order holding stock — the row is
  // then indistinguishable from a real one, which is the opposite of what a reader needs.
  const status = order?.status || "";
  const reservation = reservationState(order, nowMs);
  const lapsed = reservation === RESERVATION_STATE.LAPSED;
  return {
    id: order?.id ?? null,
    orderNo: order?.order_no || "",
    customerName: order?.customer_name || "Walk-in customer",
    customerMobile: order?.customer_mobile || "",
    // Carried through so a bill raised from this order reaches the right ledger. Nullable on the
    // order by design — a first-time caller has no customer record — so it is passed as-is and the
    // bill falls back to a walk-in only when there genuinely is nobody to bill.
    customerId: order?.customer_id || "",
    deliveryAddress: order?.delivery_address || "",
    source: order?.source || "PHONE",
    status,
    reservation,
    items: Array.isArray(order?.items) ? order.items : [],
    value: orderValue(order),
    paymentState: order?.payment_state || null,
    amountPaid: Number(order?.amount_paid) || 0,
    paymentReference: order?.payment_reference || "",
    // Empty when the money question is settled. Drives whether Send is offered at all.
    paymentWarning: paymentBlocksSending(order),
    carrier: order?.carrier || "",
    carrierReference: order?.carrier_reference || "",
    trackingUrl: order?.tracking_url || "",
    invoiceNo: order?.invoice_no || "",
    billed: Boolean(String(order?.sale_id || "").trim()),
    warning: lapsed
      ? "The stock held for this order went back on the shelf after six hours. Check it is still in the shop before packing."
      : "",
    actions: nextStatuses(status)
      .map((next) => ({ to: next, ...ACTION_LABELS[next] }))
      .filter((action) => Boolean(action.label))
      // Send disappears until the money question is answered rather than appearing and refusing.
      // Every action this board offers is one the lifecycle accepts; a button that argues back is
      // how an operator learns to stop reading the messages.
      .filter((action) => !(action.to === ORDER_STATUS.SENT && paymentBlocksSending(order))),
  };
};

/**
 * The board: three working columns, plus everything finished.
 *
 * Delivered, cancelled and returned orders are kept rather than hidden. A board that dropped an
 * order the moment it finished would make "did that actually go out?" unanswerable the next
 * morning, which is the question this module exists to answer.
 */
export const buildOrdersBoard = (orders = [], nowMs = Date.now()) => {
  const presented = (Array.isArray(orders) ? orders : []).map((order) => presentOrder(order, nowMs));
  const columns = ORDER_BOARD_COLUMNS.map((column) => ({
    ...column,
    orders: presented.filter((order) => order.status === column.key),
  }));
  const finished = presented.filter((order) => [
    ORDER_STATUS.DELIVERED,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.RETURNED,
  ].includes(order.status));
  // Anything whose status this app does not know about. It belongs nowhere on the board and would
  // otherwise be counted in no total and drawn in no column — an order that simply is not there,
  // with nothing to say it was dropped. The database refuses such a status, so reaching here means
  // something outside the app wrote it, which is precisely when silence is worst.
  const known = [...Object.values(ORDER_STATUS)];
  const unknown = presented.filter((order) => !known.includes(order.status));
  const needsAttention = [
    ...presented.filter((order) => order.warning),
    ...unknown.map((order) => ({
      ...order,
      warning: `This order has an unrecognised status (${order.status || "blank"}) and cannot be worked on here.`,
    })),
  ];
  return {
    columns,
    finished,
    unknown,
    needsAttention,
    openCount: columns.reduce((total, column) => total + column.orders.length, 0),
    reservedValue: columns
      .filter((column) => column.key !== ORDER_STATUS.SENT)
      .reduce((total, column) => total + column.orders.reduce((sum, order) => sum + order.value, 0), 0),
  };
};

/**
 * Whether a move may be attempted, and what to say if not.
 *
 * Sending requires a carrier: an order marked sent with no record of who took it is a parcel the
 * shop cannot answer a question about, and the customer's only question is where it is.
 */
export const validateOrderAction = ({ order, to, carrier = "", reason = "" } = {}) => {
  const from = order?.status;
  if (!canTransition(from, to)) {
    return { ok: false, message: `This order cannot go from ${from} to ${to}.` };
  }
  if (to === ORDER_STATUS.SENT) {
    // Money before goods. Asked here as well as shown on the card, so the answer cannot be skipped
    // by a caller that did not draw the card.
    const unpaid = paymentBlocksSending(order);
    if (unpaid) return { ok: false, message: unpaid };
    if (!String(carrier || "").trim()) {
      return { ok: false, message: "Enter who is carrying this order before marking it sent." };
    }
  }
  if (to === ORDER_STATUS.CANCELLED && !String(reason || "").trim()) {
    return { ok: false, message: "Give a reason for cancelling, so the customer can be told why." };
  }
  return { ok: true, message: "" };
};

export const ORDER_QUEUE_STATUS = Object.freeze({
  READY: "READY",
  LOADING: "LOADING",
  ERROR: "ERROR",
  NOT_PERMITTED: "NOT_PERMITTED",
});

/**
 * Orders that arrived with no shop attached, and what to say when there are none.
 *
 * A website order or a WhatsApp to the company number has nobody handling it yet.
 * `docs/order-routing-decision.md` rules that such an order never reaches a counter -- it waits in
 * the cloud until a person decides -- so this list is a read over the API and is empty on every
 * device that is not entitled to see it.
 *
 * The three empties are kept apart, which is the CLAUDE.md rule wearing this screen's clothes.
 * "Nobody is waiting", "you may not look" and "the list would not load" all produce no rows, and a
 * screen that renders them identically tells an Owner there is nothing to hand out when in fact
 * nothing could be checked -- while a customer waits for a delivery nobody has been given.
 */
export const resolveUnassignedQueue = ({
  orders = [],
  loadState = "loaded",
  loadError = "",
  permitted = true,
} = {}) => {
  const base = { orders: [], countLabel: "0", message: "" };
  if (!permitted) {
    return {
      ...base,
      status: ORDER_QUEUE_STATUS.NOT_PERMITTED,
      // Not "0". A cashier seeing zero would reasonably conclude nothing is waiting.
      countLabel: "",
      message: "",
    };
  }
  if (loadState === "loading" || loadState === "idle") {
    return { ...base, status: ORDER_QUEUE_STATUS.LOADING, countLabel: "...", message: "" };
  }
  if (loadError) {
    return {
      ...base,
      status: ORDER_QUEUE_STATUS.ERROR,
      countLabel: "Unavailable",
      message: loadError,
    };
  }

  const rows = (Array.isArray(orders) ? orders : []).map((order) => ({
    id: canonicalInventoryId(order?.global_id ?? order?.id),
    orderNo: String(order?.order_no ?? "").trim() || "(no number)",
    customerName: String(order?.customer_name ?? "").trim() || "Unnamed customer",
    customerMobile: String(order?.customer_mobile ?? "").trim(),
    deliveryAddress: String(order?.delivery_address ?? "").trim(),
    source: String(order?.source ?? "").trim().toUpperCase() || "OTHER",
    takenAtBranchName: String(order?.taken_at_branch_name ?? "").trim(),
    items: Array.isArray(order?.items) ? order.items : [],
    createdAt: order?.created_at ?? null,
  }));

  return {
    status: ORDER_QUEUE_STATUS.READY,
    orders: rows,
    countLabel: String(rows.length),
    // A real zero is a real answer here, and a good one: nobody is waiting.
    message: rows.length === 0 ? "No orders are waiting to be given to a shop." : "",
  };
};

/**
 * Is this a shop this order can be handed to?
 *
 * Deliberately thin. The server re-checks the branch belongs to the company, is active, and has a
 * counter that can actually receive the order -- this exists so a person is told before the round
 * trip, not instead of it.
 */
export const validateOrderAssignment = ({ orderId, branchId, currentBranchId } = {}) => {
  const problems = [];
  if (canonicalInventoryId(orderId) === "") problems.push("Choose an order.");
  if (canonicalInventoryId(branchId) === "") problems.push("Choose the shop that will handle it.");
  if (
    canonicalInventoryId(branchId) !== ""
    && canonicalInventoryId(branchId) === canonicalInventoryId(currentBranchId)
  ) {
    problems.push("That shop is already handling this order.");
  }
  return { ok: problems.length === 0, problems };
};

const blank = (value) => value === null || value === undefined || String(value).trim() === "";

/**
 * The lines of a new order, or the first problem in words naming the line.
 *
 * A line with an item but no quantity used to be dropped without a word: an operator taking
 * "Apple 2 kg and Kiwi" saved an order for Apple only. Now only a wholly blank line (the spare row)
 * is left out; anything half-filled is refused, naming the item. A rate of zero is refused too: it
 * is not "no rate given", it would show the customer as owing nothing.
 */
export const buildOrderDraftLines = (items = [], products = []) => {
  const catalogue = Array.isArray(products) ? products : [];
  const lines = [];
  const rows = Array.isArray(items) ? items : [];
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index] || {};
    if (blank(line.product_id) && blank(line.quantity) && blank(line.agreed_rate)) continue;
    const label = `Line ${index + 1}`;
    if (blank(line.product_id)) return { ok: false, lines: [], message: `${label}: choose an item, or remove the line.` };
    const product = catalogue.find((candidate) => canonicalInventoryId(candidate?.id) !== "" && canonicalInventoryId(candidate.id) === canonicalInventoryId(line.product_id));
    if (!product) return { ok: false, lines: [], message: `${label}: that item is no longer in the list. Choose it again.` };
    const name = String(product.product_name || "").trim() || label;
    const quantity = blank(line.quantity) ? Number.NaN : Number(line.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) return { ok: false, lines: [], message: `${name}: enter a quantity, or remove the line.` };
    const agreedRate = blank(line.agreed_rate) ? Number.NaN : Number(line.agreed_rate);
    if (!(agreedRate > 0)) {
      return { ok: false, lines: [], message: `${name}: enter the rate you quoted. It fills in from today's rate when you pick the item.` };
    }
    lines.push({
      product_id: String(product.id),
      product_name: product.product_name,
      unit: product.unit || "",
      quantity,
      agreed_rate: agreedRate,
      // The lot chosen when the order was taken (5 Dec 2026); null leaves it to billing, oldest first.
      inventory_lot_id: blank(line.inventory_lot_id) ? null : String(line.inventory_lot_id).trim(),
    });
  }
  if (lines.length === 0) return { ok: false, lines: [], message: "Add at least one item with a quantity." };
  return { ok: true, lines, message: "" };
};
