"use strict";

const crypto = require("crypto");
const { registerScopeManagementRoutes } = require("./scopeManagement");
const {
  postStockTransferDispatch,
  postStockTransferReceipt,
} = require("./ledgerDocumentPosting");
const { indiaBusinessDateKey } = require("./saleReturns");

const TRANSFER_TRANSITIONS = Object.freeze({
  DRAFT: Object.freeze({ submit: "APPROVAL_PENDING", cancel: "CANCELLED" }),
  APPROVAL_PENDING: Object.freeze({ approve: "APPROVED_RESERVED", reject: "REJECTED" }),
  // `cancel` here releases the reservation. Sales and waste do not consult stock_reservations, so
  // the held crates can be sold before dispatch, and without a way out the consignment would sit
  // refusing dispatch with TRANSFER_STOCK_CHANGED forever.
  APPROVED_RESERVED: Object.freeze({ dispatch: "DISPATCHED_IN_TRANSIT", cancel: "CANCELLED" }),
  DISPATCHED_IN_TRANSIT: Object.freeze({
    receive: "RECEIVED",
    partial_receive: "PARTIALLY_RECEIVED",
    discrepancy: "DISCREPANCY_RESOLUTION",
  }),
  PARTIALLY_RECEIVED: Object.freeze({
    receive: "RECEIVED",
    discrepancy: "DISCREPANCY_RESOLUTION",
  }),
  DISCREPANCY_RESOLUTION: Object.freeze({
    return: "RETURN_IN_TRANSIT",
    resolve: "CLOSED",
  }),
  RETURN_IN_TRANSIT: Object.freeze({ source_receive: "CLOSED" }),
  RECEIVED: Object.freeze({ close: "CLOSED" }),
});

const cleanText = (value, max = 220) => String(value ?? "").trim().slice(0, max);
/**
 * A numeric row id, or `null`.
 *
 * Strict on purpose: only a whole positive number, or a string of digits with no leading zero, is
 * an id. `parseInt` read the leading digits of anything, so a transfer's uuid global id such as
 * `7e1c...` became transfer #7 and the action landed on somebody else's consignment. Anything that
 * is not plainly a number is an opaque reference and is resolved by global id, never parsed.
 */
const positiveId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

/** Quantities carry three decimals; compare them there, not on raw floats (0.1 + 0.2 > 0.3). */
const roundQuantity = (value) => Math.round(Number(value) * 1000) / 1000;

/**
 * Where a desktop's reference to a product or lot can be found.
 *
 * The desktop names rows by their snapshot id: the cloud `global_id` when the row has one, or
 * `product-<id>` / `inventory-lot-<id>` when it did not (syncReferenceBootstrap's COALESCE). The
 * alias therefore only ever names a row whose `global_id` is still NULL, and is matched that way.
 */
const ENTITY_REFERENCES = Object.freeze({
  product: Object.freeze({ table: "products", alias: /^product-([1-9]\d*)$/ }),
  lot: Object.freeze({ table: "inventory_batches", alias: /^inventory-lot-([1-9]\d*)$/ }),
});

/**
 * Resolve a product or lot reference to its numeric row id within one company, or `null`.
 *
 * A plain number is taken as the row id (checked against the company when `verifyNumeric` is set).
 * Anything else is looked up by `global_id`, then by the alias above -- never by reading digits
 * out of it.
 */
const resolveEntityReference = async (client, kind, value, companyId, { verifyNumeric = false } = {}) => {
  const numeric = positiveId(value);
  // `verifyNumeric` is for callers with no later company-scoped query to catch a foreign row id.
  if (numeric && !verifyNumeric) return numeric;
  if (numeric) {
    const owned = await client.query(
      `SELECT id FROM ${ENTITY_REFERENCES[kind].table} WHERE id = $1 AND company_id = $2`,
      [numeric, companyId]
    );
    return owned.rows?.[0] ? numeric : null;
  }
  const reference = cleanText(value);
  if (!reference) return null;
  const { table, alias } = ENTITY_REFERENCES[kind];
  const byGlobalId = await client.query(
    `SELECT id FROM ${table} WHERE global_id = $1 AND company_id = $2 LIMIT 2`,
    [reference, companyId]
  );
  // Two rows answering one global id is not a reference we can act on; refuse rather than pick.
  if ((byGlobalId.rows || []).length > 1) return null;
  if (byGlobalId.rows?.[0]) return positiveId(byGlobalId.rows[0].id);
  const aliased = alias.exec(reference);
  if (!aliased) return null;
  const byAlias = await client.query(
    `SELECT id FROM ${table} WHERE id = $1 AND company_id = $2 AND global_id IS NULL`,
    [positiveId(aliased[1]), companyId]
  );
  return byAlias.rows?.[0] ? positiveId(byAlias.rows[0].id) : null;
};
const positiveNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
const jsonValue = (value) => (value && typeof value === "object" ? value : {});
const normalizedRole = (context) => cleanText(context?.role).replace(/[\s_-]+/g, "").toUpperCase();
const isOwner = (context) => normalizedRole(context) === "OWNER";
const permissionEnabled = (permissions, permission) => jsonValue(permissions)[permission] === true;

const canUseConsolidatedReports = (context) =>
  isOwner(context) &&
  context?.fixed_operational === false &&
  permissionEnabled(context.device_permissions, "consolidated_reports") &&
  permissionEnabled(context.staff_permissions, "consolidated_reports");

const canManageAssignments = (context) =>
  isOwner(context) &&
  permissionEnabled(context.device_permissions, "manage_assignments") &&
  permissionEnabled(context.staff_permissions, "manage_assignments");

const nextTransferStatus = (currentStatus, action) =>
  TRANSFER_TRANSITIONS[cleanText(currentStatus).toUpperCase()]?.[cleanText(action).toLowerCase()] || null;

const routeError = (status, code, message, details) => {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.details = details;
  return error;
};

/**
 * A row found by an idempotency key, returned only to its own company.
 *
 * Keys are unique across the whole table and chosen by the client, so a key seen before may belong
 * to another company. Replaying it must not hand that company's row back; it is refused instead.
 */
const replayedForCompany = (row, context) => {
  if (!row) return null;
  if (Number(row.company_id) !== Number(context.company_id)) {
    throw routeError(409, "IDEMPOTENCY_KEY_CONFLICT", "This operation key was already used for a different request");
  }
  return row;
};

const requiredIdempotencyKey = (body) => {
  const key = cleanText(body?.idempotency_key || body?.operation_id);
  if (!key) throw routeError(400, "IDEMPOTENCY_KEY_REQUIRED", "An idempotency key is required");
  return key;
};

const SUPPLIER_ACCOUNT_TYPES = new Set([
  "SUPPLIER",
  "TRANSPORT_VENDOR",
  "COMMISSION_AGENT",
]);
const SUPPLIER_TYPES = new Set([
  "LOCAL_SUPPLIER",
  "IMPORTED_SUPPLIER",
  "COMMISSION_AGENT",
  "TRANSPORT_VENDOR",
]);
const supplierTypeFromAccountType = (value) => ({
  SUPPLIER: "LOCAL_SUPPLIER",
  TRANSPORT_VENDOR: "TRANSPORT_VENDOR",
  COMMISSION_AGENT: "COMMISSION_AGENT",
})[cleanText(value).toUpperCase()] || cleanText(value).toUpperCase();
const readSupplierMasterPayload = (body = {}) => {
  const supplierType = supplierTypeFromAccountType(body.supplier_type || body.account_type || "SUPPLIER");
  const openingBalance = Number(body.opening_balance || 0);
  if (!SUPPLIER_TYPES.has(supplierType) || !Number.isFinite(openingBalance) || openingBalance < 0) {
    throw routeError(400, "SUPPLIER_INVALID", "Enter valid supplier account details");
  }
  const supplierName = cleanText(body.supplier_name || body.account_name, 160);
  if (!supplierName) throw routeError(400, "SUPPLIER_NAME_REQUIRED", "Supplier name is required");
  return {
    supplier_name: supplierName,
    firm_name: cleanText(body.firm_name, 160) || null,
    mobile_number: cleanText(body.mobile_number, 30) || null,
    alternate_number: cleanText(body.alternate_number, 30) || null,
    address: cleanText(body.address, 2000) || null,
    city: cleanText(body.city, 100) || null,
    gst_number: cleanText(body.gst_number, 60) || null,
    bank_name: cleanText(body.bank_name, 120) || null,
    account_number: cleanText(body.account_number, 80) || null,
    ifsc_code: cleanText(body.ifsc_code, 30) || null,
    upi_id: cleanText(body.upi_id, 120) || null,
    notes: cleanText(body.notes, 2000) || null,
    opening_balance: openingBalance,
    supplier_type: supplierType,
    active: body.active !== false,
    whatsapp_number: cleanText(body.whatsapp_number, 30) || null,
    whatsapp_opt_in: body.whatsapp_opt_in !== false,
  };
};

const supplierReferencePayload = (supplier) => ({
  id: Number(supplier.id),
  company_id: Number(supplier.company_id),
  supplier_name: supplier.supplier_name,
  firm_name: supplier.firm_name || null,
  supplier_type: supplier.supplier_type,
  active: supplier.active !== false,
  created_at: supplier.created_at,
  updated_at: supplier.updated_at,
});

const withTransaction = async (database, work, context = null, operationId = null) => {
  const client = typeof database.connect === "function" ? await database.connect() : database;
  try {
    await client.query("BEGIN");
    if (context) {
      await client.query(
        `SELECT
           SET_CONFIG('froozerp.device_id', $1, TRUE),
           SET_CONFIG('froozerp.user_id', $2, TRUE),
           SET_CONFIG('froozerp.operation_id', $3, TRUE)`,
        [
          cleanText(context.device_id, 160),
          String(positiveId(context.user_id) || ""),
          cleanText(operationId, 220),
        ]
      );
    }
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    if (client !== database && typeof client.release === "function") client.release();
  }
};

const validateLocation = async (database, companyId, branchId, locationId) => {
  const result = await database.query(
    `SELECT id, company_id, branch_id, location_name, active
     FROM operational_locations
     WHERE id = $1 AND company_id = $2 AND branch_id = $3`,
    [locationId, companyId, branchId]
  );
  const row = result.rows?.[0];
  if (!row || row.active === false) {
    throw routeError(422, "INVALID_OPERATIONAL_LOCATION", "The operational location is not active in the selected branch");
  }
  return row;
};

const validateTransferScope = async (database, context, body) => {
  const mode = cleanText(body?.initiation_mode).toUpperCase();
  if (!["SOURCE_INITIATED", "DESTINATION_REQUESTED"].includes(mode)) {
    throw routeError(400, "INVALID_INITIATION_MODE", "Transfer initiation_mode must identify source or destination initiation");
  }
  const selectedBranchId = positiveId(
    mode === "SOURCE_INITIATED" ? body.destination_branch_id : body.source_branch_id
  );
  const selectedLocationId = positiveId(
    mode === "SOURCE_INITIATED"
      ? body.destination_operational_location_id
      : body.source_operational_location_id
  );
  if (!selectedBranchId || !selectedLocationId) {
    throw routeError(400, "TRANSFER_LOCATION_REQUIRED", "The other operational location is required");
  }
  await validateLocation(database, context.company_id, selectedBranchId, selectedLocationId);
  const source =
    mode === "SOURCE_INITIATED"
      ? { branch_id: context.branch_id, operational_location_id: context.operational_location_id }
      : { branch_id: selectedBranchId, operational_location_id: selectedLocationId };
  const destination =
    mode === "SOURCE_INITIATED"
      ? { branch_id: selectedBranchId, operational_location_id: selectedLocationId }
      : { branch_id: context.branch_id, operational_location_id: context.operational_location_id };
  if (source.operational_location_id === destination.operational_location_id) {
    throw routeError(422, "TRANSFER_LOCATIONS_IDENTICAL", "Source and destination locations must differ");
  }
  return { mode, source, destination };
};

const validateAssignmentPreview = async (database, context, body, type) => {
  if (!canManageAssignments(context)) {
    throw routeError(403, "ASSIGNMENT_ADMIN_REQUIRED", "Owner assignment permission is required");
  }
  const branchId = positiveId(body?.target_branch_id || body?.branch_id);
  const locationId = positiveId(
    body?.target_operational_location_id || body?.operational_location_id
  );
  if (!branchId || !locationId) {
    throw routeError(400, "ASSIGNMENT_SCOPE_REQUIRED", "Branch and operational location are required");
  }
  const location = await validateLocation(database, context.company_id, branchId, locationId);
  if (type === "staff") {
    const userId = positiveId(body?.target_user_id || body?.user_id);
    if (!userId) throw routeError(400, "USER_REQUIRED", "A user is required");
    const user = await database.query(
      `SELECT u.id, u.username, u.active, r.role_name
       FROM users u LEFT JOIN roles r ON r.id = u.role_id
       WHERE u.id = $1`,
      [userId]
    );
    if (!user.rows?.[0] || user.rows[0].active === false) {
      throw routeError(404, "USER_NOT_AVAILABLE", "The selected user is not active");
    }
    return { type, location, subject: user.rows[0], would_write: false };
  }
  const deviceId = cleanText(body?.target_device_id || body?.device_id, 160);
  if (!deviceId) throw routeError(400, "DEVICE_REQUIRED", "A canonical device ID is required");
  const device = await database.query(
    `SELECT device_id, device_name, device_type, status
     FROM authorized_devices WHERE device_id = $1`,
    [deviceId]
  );
  if (!device.rows?.[0]) throw routeError(404, "DEVICE_NOT_FOUND", "The selected device does not exist");
  if (cleanText(device.rows[0].status).toUpperCase() !== "APPROVED") {
    throw routeError(409, "DEVICE_NOT_APPROVED", "The selected device is not approved");
  }
  const pending = await database.query(
    `SELECT COUNT(*)::int AS count
     FROM sync_inbox_operations
     WHERE source_device_id = $1
       AND COALESCE(sync_status, 'pending') IN ('pending', 'failed', 'conflict')`,
    [deviceId]
  );
  const pendingCount = Number(pending.rows?.[0]?.count || 0);
  return {
    type,
    location,
    subject: device.rows[0],
    pending_sync_count: pendingCount,
    reassignment_allowed: pendingCount === 0,
    would_write: false,
  };
};

const PAYMENT_SOURCES = Object.freeze({
  CUSTOMER_PAYMENT: { table: "customer_payments", amount: "payment_amount" },
  SUPPLIER_PAYMENT: { table: "supplier_payments", amount: "payment_amount" },
  SALE_PAYMENT: { table: "sale_payments", amount: "amount" },
});
const PAYMENT_TARGETS = Object.freeze({
  SALE: { table: "sales", amount: "total_amount" },
  SUPPLIER_BILL: { table: "supplier_bills", amount: "total_amount" },
});

const validatePaymentAllocation = async (database, context, body) => {
  const sourceType = cleanText(body?.payment_entity_type, 40).toUpperCase();
  const targetType = cleanText(body?.target_entity_type, 40).toUpperCase();
  const sourceId = positiveId(body?.payment_entity_id);
  const targetId = positiveId(body?.target_entity_id);
  const amount = positiveNumber(body?.allocated_amount);
  const source = PAYMENT_SOURCES[sourceType];
  const target = PAYMENT_TARGETS[targetType];
  if (!source || !target || !sourceId || !targetId || !amount) {
    throw routeError(400, "PAYMENT_ALLOCATION_INCOMPLETE", "Supported payment, target, and positive allocation amount are required");
  }
  const sourceResult = await database.query(
    `SELECT ${source.amount} AS amount FROM ${source.table}
     WHERE id = $1 AND company_id = $2 AND operational_location_id = $3`,
    [sourceId, context.company_id, context.operational_location_id]
  );
  if (!sourceResult.rows?.[0]) {
    throw routeError(404, "PAYMENT_NOT_FOUND", "Payment does not belong to the active operational location");
  }
  const targetResult = await database.query(
    `SELECT ${target.amount} AS amount FROM ${target.table}
     WHERE id = $1 AND company_id = $2`,
    [targetId, context.company_id]
  );
  if (!targetResult.rows?.[0]) throw routeError(404, "ALLOCATION_TARGET_NOT_FOUND", "Allocation target does not belong to this company");
  const allocated = await database.query(
    `SELECT
       COALESCE(SUM(allocated_amount) FILTER (
         WHERE payment_entity_type = $1 AND payment_entity_id = $2
       ), 0) AS payment_allocated,
       COALESCE(SUM(allocated_amount) FILTER (
         WHERE target_entity_type = $3 AND target_entity_id = $4
       ), 0) AS target_allocated
     FROM payment_allocations WHERE company_id = $5`,
    [sourceType, String(sourceId), targetType, String(targetId), context.company_id]
  );
  if (Number(allocated.rows[0]?.payment_allocated || 0) + amount > Number(sourceResult.rows[0].amount)) {
    throw routeError(409, "PAYMENT_OVER_ALLOCATION", "Allocation exceeds the unallocated payment amount");
  }
  if (Number(allocated.rows[0]?.target_allocated || 0) + amount > Number(targetResult.rows[0].amount)) {
    throw routeError(409, "TARGET_OVER_ALLOCATION", "Allocation exceeds the target amount");
  }
  return { sourceType, targetType, sourceId, targetId, amount };
};

/**
 * The permission key each side of an allocation demands, keyed by the entity type that names it.
 *
 * An allocation does not move money on its own — it decides which invoice an already-recorded
 * payment settles — but it is what makes a supplier's bill read as paid and a customer's sale read
 * as cleared, so it needs the same authority as recording the payment did.
 */
const PAYMENT_ALLOCATION_PERMISSIONS = Object.freeze({
  CUSTOMER_PAYMENT: "customer_payments",
  SALE_PAYMENT: "customer_payments",
  SUPPLIER_PAYMENT: "supplier_payments",
  SALE: "customer_payments",
  SUPPLIER_BILL: "supplier_payments",
});

/**
 * Which authorities one allocation request needs, read from the payment and target it names.
 *
 * A fixed key would be wrong in one direction or the other: `supplier_payments` alone stops a
 * Cashier settling a customer's sale, and `customer_payments` alone hands the counter the supplier
 * ledger. An unrecognised type demands both rather than none, because "no key" here means the
 * request walks past the check entirely — it still fails validation a moment later, but from behind
 * the guard rather than in front of it.
 */
const paymentAllocationPermissions = (req) => {
  const named = [req?.body?.payment_entity_type, req?.body?.target_entity_type]
    .map((value) => PAYMENT_ALLOCATION_PERMISSIONS[cleanText(value, 40).toUpperCase()]);
  return named.every(Boolean)
    ? [...new Set(named)]
    : ["customer_payments", "supplier_payments"];
};

/**
 * The keys a request must satisfy — all of them, not any one.
 *
 * `permission` is allowed to be a function of the request because a route whose authority depends
 * on what the body names cannot be described by a literal. Anything falsy drops out, so a route
 * declaring no permission is unchanged.
 */
const requiredPermissions = (permission, req) => {
  const declared = typeof permission === "function" ? permission(req) : permission;
  return (Array.isArray(declared) ? declared : [declared]).filter(Boolean);
};

const transferActionItems = (body) => new Map(
  (Array.isArray(body?.items) ? body.items : [])
    .map((item) => [positiveId(item.item_id), item])
    .filter(([itemId]) => itemId)
);

/**
 * Give an unallocated request line its crates.
 *
 * A branch asking another branch for stock names a product and a quantity, not a lot -- it cannot
 * see the other branch's lots. Approval is where the branch that holds the fruit says which crates
 * it is sending, and it may split one request across several.
 *
 * Splitting is done by rewriting the request row to the first crate and inserting a row per further
 * crate, rather than by letting one row carry several. Every step after this -- reserve, dispatch,
 * receive, and the destination lot the receiving branch ends up with -- assumes one row means one
 * crate, and each crate carries its own purchase cost into the receiving branch's margin. Teaching
 * all of that to handle a list would be a far larger change than making the list into rows here.
 *
 * Each named lot is checked against the *source* location, so an approver cannot allocate a crate
 * belonging to somewhere else, and against what is genuinely free after existing reservations.
 */
const allocateRequestedTransferItem = async (client, transfer, item, allocations) => {
  const rows = [];
  for (const entry of Array.isArray(allocations) ? allocations : []) {
    const quantity = positiveNumber(entry?.quantity);
    if (!cleanText(entry?.source_lot_id) || !quantity) continue;
    // The approver picks crates from its own snapshot, which names them by global id. A crate that
    // names a lot we cannot find is refused by name: dropping it would approve less than was chosen.
    const lotId = await resolveEntityReference(client, "lot", entry.source_lot_id, transfer.company_id);
    if (!lotId) {
      throw routeError(422, "TRANSFER_ALLOCATION_INVALID", "That lot is not available at this location");
    }
    rows.push({ lotId, quantity });
  }

  if (rows.length === 0) {
    throw routeError(
      422,
      "TRANSFER_ALLOCATION_REQUIRED",
      "Choose which lots this stock is coming from before approving"
    );
  }

  const total = roundQuantity(rows.reduce((sum, entry) => sum + entry.quantity, 0));
  const requested = roundQuantity(item.requested_quantity);
  if (total > requested) {
    throw routeError(
      422,
      "TRANSFER_ALLOCATION_EXCEEDS_REQUEST",
      "The lots chosen add up to more than was asked for"
    );
  }

  const prepared = [];
  for (const entry of rows) {
    const lot = await client.query(
      `SELECT ib.id, ib.effective_cost_per_unit,
              GREATEST(ib.remaining_qty - COALESCE(SUM(sr.quantity) FILTER (WHERE sr.status = 'ACTIVE'), 0), 0) AS available
       FROM inventory_batches ib
       LEFT JOIN stock_reservations sr ON sr.inventory_batch_id = ib.id
       WHERE ib.id = $1 AND ib.product_id = $2 AND ib.company_id = $3
         AND ib.branch_id = $4 AND ib.operational_location_id = $5
         AND ib.deleted_at IS NULL
       GROUP BY ib.id, ib.effective_cost_per_unit`,
      [
        entry.lotId,
        item.product_id,
        transfer.company_id,
        transfer.source_branch_id,
        transfer.source_operational_location_id,
      ]
    );
    const found = lot.rows?.[0];
    if (!found) {
      // Deliberately one message for "no such lot", "not this product" and "not this location".
      // Telling an approver which of the three it was would map out another location's stock.
      throw routeError(422, "TRANSFER_ALLOCATION_INVALID", "That lot is not available at this location");
    }
    if (Number(found.available) < entry.quantity) {
      throw routeError(409, "TRANSFER_STOCK_UNAVAILABLE", "That lot no longer holds the quantity being allocated");
    }
    prepared.push({ ...entry, costRate: found.effective_cost_per_unit });
  }

  const [first, ...rest] = prepared;
  await client.query(
    `UPDATE inventory_transfer_items
     SET source_lot_id = $2, requested_quantity = $3, original_cost_rate = $4
     WHERE id = $1`,
    [item.id, first.lotId, first.quantity, first.costRate]
  );
  const created = [];
  for (const entry of rest) {
    const inserted = await client.query(
      `INSERT INTO inventory_transfer_items
        (transfer_id, product_id, source_lot_id, requested_quantity, original_cost_rate)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [transfer.id, item.product_id, entry.lotId, entry.quantity, entry.costRate]
    );
    created.push(inserted.rows[0].id);
  }
  return created;
};

/**
 * What a quantity off this transfer item is worth, in rupees.
 *
 * `original_cost_rate` is the landed cost frozen when the crates were chosen, which is what the
 * approver saw and what both legs of the transfer must use. Older rows may not have it, so the
 * lot's own landed cost and then its goods-only rate stand behind it -- the same COALESCE order
 * every valuation query in the backend uses. A genuinely free lot values at zero and posts
 * nothing, which is correct: moving nothing's worth of stock is not an entry.
 */
const transferItemMovementValue = (item, quantity) => {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const candidates = [item?.original_cost_rate, item?.effective_cost_per_unit, item?.purchase_rate];
  for (const candidate of candidates) {
    const rate = Number(candidate);
    if (Number.isFinite(rate) && rate > 0) return Math.round(qty * rate * 100) / 100;
  }
  return 0;
};

const applyTransferStockEffect = async (client, transfer, action, body, context, idempotencyKey) => {
  // Cancelling gives back whatever approval held. A DRAFT has no reservations, so this is a no-op
  // there; from APPROVED_RESERVED it is what frees the crates for sale again.
  if (action === "cancel") {
    await client.query(
      `UPDATE stock_reservations sr
       SET status = 'RELEASED', released_at = CURRENT_TIMESTAMP
       FROM inventory_transfer_items ti
       WHERE ti.id = sr.transfer_item_id AND ti.transfer_id = $1 AND sr.status = 'ACTIVE'`,
      [transfer.id]
    );
    return [];
  }
  if (!["approve", "dispatch", "receive", "partial_receive", "source_receive"].includes(action)) return [];
  const supplied = transferActionItems(body);

  // Approval is the step that turns "10 kg of apples" into named crates, so it runs before the
  // join below -- which is an inner join on the lot and would otherwise drop every unallocated row
  // silently, advancing the transfer with no fruit behind it.
  if (action === "approve") {
    const unallocated = await client.query(
      `SELECT id, product_id, requested_quantity
       FROM inventory_transfer_items
       WHERE transfer_id = $1 AND source_lot_id IS NULL
       ORDER BY id
       FOR UPDATE`,
      [transfer.id]
    );
    for (const item of unallocated.rows) {
      const instruction = supplied.get(Number(item.id));
      await allocateRequestedTransferItem(client, transfer, item, instruction?.allocations);
    }
  }

  const itemsResult = await client.query(
    `SELECT ti.*, ib.remaining_qty, ib.purchase_rate, ib.effective_cost_per_unit,
            ib.supplier_id, ib.supplier_name, ib.batch_no
     FROM inventory_transfer_items ti
     JOIN inventory_batches ib ON ib.id = ti.source_lot_id
     WHERE ti.transfer_id = $1 ORDER BY ti.id FOR UPDATE OF ti, ib`,
    [transfer.id]
  );
  if (itemsResult.rows.length === 0) {
    throw routeError(409, "TRANSFER_ITEMS_MISSING", "Transfer has no stock items");
  }

  // The join above cannot see an item with no lot, so an unallocated row left behind by any path
  // other than approve would mean "this quantity quietly moved nowhere". Counted separately and
  // refused by name rather than left to be discovered as a shortage at the far end.
  const stillUnallocated = await client.query(
    "SELECT COUNT(*)::INT AS pending FROM inventory_transfer_items WHERE transfer_id = $1 AND source_lot_id IS NULL",
    [transfer.id]
  );
  if (Number(stillUnallocated.rows[0]?.pending || 0) > 0) {
    throw routeError(
      409,
      "TRANSFER_NOT_ALLOCATED",
      "Some of this request has no lot chosen yet, so it cannot move"
    );
  }

  // What this action actually moved, one entry per lot, for the ledger. The route cannot work it
  // out from the rows afterwards -- a partial receipt leaves running totals, not a delta -- so it
  // is collected here and handed back.
  const movements = [];

  for (const item of itemsResult.rows) {
    const requested = Number(item.requested_quantity);
    if (action === "approve") {
      // Falls back to the requested quantity when the caller supplied an entry but no
      // `approved_quantity`. An entry carrying only `allocations` is the normal shape for a request
      // whose crates were just chosen: the amount is already settled by the allocation, and reading
      // a missing field as zero would refuse the very approval that produced it.
      const instruction = supplied.get(Number(item.id));
      const approved = positiveNumber(instruction?.approved_quantity) || requested;
      if (!approved || approved > requested) {
        throw routeError(422, "INVALID_APPROVED_QUANTITY", "Approved quantity must be positive and cannot exceed requested quantity");
      }
      const reservations = await client.query(
        `SELECT COALESCE(SUM(quantity), 0) AS reserved
         FROM stock_reservations
         WHERE inventory_batch_id = $1 AND status = 'ACTIVE'`,
        [item.source_lot_id]
      );
      const available = roundQuantity(Number(item.remaining_qty) - Number(reservations.rows[0]?.reserved || 0));
      if (available < roundQuantity(approved)) {
        throw routeError(409, "TRANSFER_STOCK_UNAVAILABLE", "Source stock is no longer available for approval");
      }
      await client.query(
        `UPDATE inventory_transfer_items
         SET approved_quantity = $2, reserved_quantity = $2
         WHERE id = $1`,
        [item.id, approved]
      );
      await client.query(
        `INSERT INTO stock_reservations
          (company_id, branch_id, operational_location_id, inventory_batch_id,
           transfer_item_id, quantity, status, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          transfer.company_id,
          transfer.source_branch_id,
          transfer.source_operational_location_id,
          item.source_lot_id,
          item.id,
          approved,
          `${idempotencyKey}:reserve:${item.id}`,
        ]
      );
      continue;
    }

    if (action === "dispatch") {
      const quantity = Number(item.reserved_quantity || item.approved_quantity);
      if (quantity <= 0) throw routeError(409, "TRANSFER_NOT_RESERVED", "Transfer stock must be reserved before dispatch");
      const reduced = await client.query(
        `UPDATE inventory_batches
         SET remaining_qty = remaining_qty - $2
         WHERE id = $1 AND remaining_qty >= $2
         RETURNING id`,
        [item.source_lot_id, quantity]
      );
      if (!reduced.rows?.[0]) {
        throw routeError(409, "TRANSFER_STOCK_CHANGED", "Source stock changed after approval. Cancel this consignment to release the held stock");
      }
      await client.query(
        `UPDATE inventory_transfer_items SET dispatched_quantity = $2 WHERE id = $1`,
        [item.id, quantity]
      );
      await client.query(
        `UPDATE stock_reservations SET status = 'DISPATCHED', released_at = CURRENT_TIMESTAMP
         WHERE transfer_item_id = $1 AND status = 'ACTIVE'`,
        [item.id]
      );
      await client.query(
        `INSERT INTO stock_transactions
          (product_id, quantity, transaction_type, remarks, user_id, branch_id, company_id, operational_location_id)
         VALUES ($1,$2,'TRANSFER_OUT',$3,$4,$5,$6,$7)`,
        [
          item.product_id,
          -quantity,
          `Transfer ${transfer.transfer_number}`,
          context.user_id,
          transfer.source_branch_id,
          transfer.company_id,
          transfer.source_operational_location_id,
        ]
      );
      movements.push({
        costAmount: transferItemMovementValue(item, quantity),
        inventoryBatchId: item.source_lot_id,
        productId: item.product_id,
      });
      continue;
    }

    if (["receive", "partial_receive"].includes(action)) {
      const requestedReceipt = supplied.get(Number(item.id));
      const receivedNow = positiveNumber(requestedReceipt?.received_quantity);
      if (!receivedNow) {
        throw routeError(422, "RECEIVED_QUANTITY_REQUIRED", "Every received transfer item needs a positive received quantity");
      }
      const remainingInTransit = roundQuantity(Number(item.dispatched_quantity) -
        Number(item.received_quantity) -
        Number(item.rejected_quantity) -
        Number(item.damaged_quantity) -
        Number(item.short_quantity));
      if (roundQuantity(receivedNow) > remainingInTransit) {
        throw routeError(422, "TRANSFER_RECEIPT_EXCEEDS_TRANSIT", "Received quantity exceeds unresolved in-transit stock");
      }
      let destinationLotId = positiveId(item.destination_lot_id);
      if (destinationLotId) {
        await client.query(
          `UPDATE inventory_batches
           SET purchase_qty = purchase_qty + $2, remaining_qty = remaining_qty + $2
           WHERE id = $1`,
          [destinationLotId, receivedNow]
        );
      } else {
        const destinationLot = await client.query(
          `INSERT INTO inventory_batches
            (global_id, product_id, batch_no, purchase_qty, remaining_qty, purchase_rate,
             effective_cost_per_unit, supplier_id, supplier_name, branch_id, company_id,
             operational_location_id, purchase_date, batch_status, stock_source)
           VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,$10,$11,CURRENT_DATE,'ACTIVE','TRANSFER')
           RETURNING id`,
          [
            `transfer-${transfer.global_id}-item-${item.id}`,
            item.product_id,
            `TR-${transfer.transfer_number}-${item.id}`,
            receivedNow,
            item.purchase_rate,
            item.effective_cost_per_unit,
            item.supplier_id,
            item.supplier_name,
            transfer.destination_branch_id,
            transfer.company_id,
            transfer.destination_operational_location_id,
          ]
        );
        destinationLotId = Number(destinationLot.rows[0].id);
      }
      await client.query(
        `UPDATE inventory_transfer_items
         SET received_quantity = received_quantity + $2,
             destination_lot_id = $3
         WHERE id = $1`,
        [item.id, receivedNow, destinationLotId]
      );
      await client.query(
        `INSERT INTO stock_transactions
          (product_id, quantity, transaction_type, remarks, user_id, branch_id, company_id, operational_location_id)
         VALUES ($1,$2,'TRANSFER_IN',$3,$4,$5,$6,$7)`,
        [
          item.product_id,
          receivedNow,
          `Transfer ${transfer.transfer_number}`,
          context.user_id,
          transfer.destination_branch_id,
          transfer.company_id,
          transfer.destination_operational_location_id,
        ]
      );
      movements.push({
        // The same per-unit figure the dispatch used, so the two sides of one transfer cannot
        // post different money and leave Stock in Transit holding a balance for ever.
        costAmount: transferItemMovementValue(item, receivedNow),
        inventoryBatchId: destinationLotId,
        productId: item.product_id,
      });
      if (action === "receive" && roundQuantity(receivedNow) !== remainingInTransit) {
        throw routeError(422, "FULL_RECEIPT_REQUIRED", "Use partial receipt when unresolved in-transit quantity remains");
      }
      continue;
    }

    if (action === "source_receive") {
      const returnedNow = positiveNumber(supplied.get(Number(item.id))?.returned_quantity);
      if (!returnedNow) throw routeError(422, "RETURNED_QUANTITY_REQUIRED", "Returned quantity is required");
      const unresolved = roundQuantity(Number(item.dispatched_quantity) - Number(item.received_quantity));
      if (roundQuantity(returnedNow) > unresolved) throw routeError(422, "RETURN_EXCEEDS_UNRESOLVED", "Returned quantity exceeds unresolved transfer stock");
      await client.query(
        "UPDATE inventory_batches SET remaining_qty = remaining_qty + $2 WHERE id = $1",
        [item.source_lot_id, returnedNow]
      );
      await client.query(
        `UPDATE inventory_transfer_items
         SET rejected_quantity = rejected_quantity + $2 WHERE id = $1`,
        [item.id, returnedNow]
      );
      movements.push({
        costAmount: transferItemMovementValue(item, returnedNow),
        inventoryBatchId: item.source_lot_id,
        productId: item.product_id,
      });
    }
  }
  return movements;
};

const registerOperationalV3Routes = ({
  app,
  database,
  resolveContext,
  middleware = [],
  sendScopeError,
  serverTimePayload = () => ({}),
  /**
   * Resolve the caller's authority for a permission key, or a falsy value if they lack it.
   *
   * Injected rather than imported so this module stays free of `server.js`. Auth-hardening A-4d
   * added it: these routes carried **no permission check of any kind**, and the supplier master
   * routes here are the ones the shipped Accounts screen actually posts to — the `/accounts`
   * equivalents in `server.js` are dead from the client. Guarding only those would have closed an
   * API hole while leaving the live path to a supplier's `opening_balance` wide open.
   */
  authorizePermission = null,
}) => {
  const guard = (handler, { write = false, permission = "" } = {}) => async (req, res) => {
    try {
      const resolved = await resolveContext(req, { requireWrite: write });
      if (resolved.error) return sendScopeError(res, resolved.error);
      const required = requiredPermissions(permission, req);
      if (required.length) {
        // A declared permission with no authorizer wired in is a misconfiguration, and the only
        // safe reading of it is "cannot establish authority". Falling through to the handler would
        // turn a wiring mistake into a silent bypass on exactly the routes that most need one.
        if (typeof authorizePermission !== "function") {
          return res.status(500).json({
            code: "OPERATIONAL_AUTHORIZATION_NOT_CONFIGURED",
            message: "Server authorization is not configured.",
          });
        }
        for (const key of required) {
          const authorized = await authorizePermission(req, key);
          if (!authorized) {
            return res.status(403).json({
              code: "OPERATIONAL_PERMISSION_REQUIRED",
              message: "You do not have permission to perform this action.",
            });
          }
        }
      }
      return await handler(req, res, resolved.context);
    } catch (error) {
      console.error(`Protocol v3 ${req.method} ${req.path} failed`, error.code || error.message);
      return res.status(error.status || 500).json({
        code: error.code || "OPERATIONAL_REQUEST_FAILED",
        message: error.status ? error.message : "Operational request failed",
        ...(error.details ? { details: error.details } : {}),
      });
    }
  };
  const use = (method, path, handler, options) =>
    app[method](path, ...middleware, guard(handler, options));

  use("get", "/api/v3/location-products", async (_req, res, context) => {
    const result = await database.query(
      `SELECT p.id AS product_id, p.product_name, p.unit, p.barcode,
              lp.enabled, lp.pos_available, lp.selling_rate, lp.reorder_level,
              COALESCE(SUM(CASE WHEN ib.batch_status <> 'CANCELLED' THEN GREATEST(ib.remaining_qty, 0) ELSE 0 END), 0) AS available_quantity
       FROM operational_location_products lp
       JOIN products p ON p.id = lp.product_id AND p.company_id = lp.company_id
       LEFT JOIN inventory_batches ib
         ON ib.product_id = p.id
        AND ib.company_id = lp.company_id
        AND ib.branch_id = lp.branch_id
        AND ib.operational_location_id = lp.operational_location_id
       WHERE lp.company_id = $1 AND lp.branch_id = $2 AND lp.operational_location_id = $3
       GROUP BY p.id, p.product_name, p.unit, p.barcode, lp.enabled, lp.pos_available, lp.selling_rate, lp.reorder_level
       ORDER BY p.product_name, p.id`,
      [context.company_id, context.branch_id, context.operational_location_id]
    );
    return res.json({ scope: context, products: result.rows, ...serverTimePayload() });
  });

  use("get", "/api/v3/suppliers", async (_req, res, context) => {
    const result = await database.query(
      `SELECT id, company_id, supplier_name, firm_name, supplier_type, active, created_at, updated_at
       FROM suppliers
       WHERE company_id = $1
       ORDER BY active DESC, supplier_name, id`,
      [context.company_id]
    );
    return res.json({
      suppliers: result.rows.map(supplierReferencePayload),
      scope: { company_id: context.company_id },
      ...serverTimePayload(),
    });
  });

  const persistSupplierMaster = async (req, context, supplierId = null, deactivate = false) => {
    const key = requiredIdempotencyKey(req.body);
    return withTransaction(database, async (client) => {
      const prior = await client.query(
        `SELECT result_payload
         FROM sync_processed_operations
         WHERE operation_id = $1 AND company_id = $2 AND entity_type = 'supplier'
         LIMIT 1`,
        [key, context.company_id]
      );
      if (prior.rows?.[0]) return prior.rows[0].result_payload.supplier;

      let supplier;
      if (supplierId) {
        const current = await client.query(
          "SELECT * FROM suppliers WHERE id = $1 AND company_id = $2 FOR UPDATE",
          [supplierId, context.company_id]
        );
        if (!current.rows?.[0]) {
          throw routeError(404, "SUPPLIER_NOT_FOUND", "Supplier does not belong to the authenticated company");
        }
        if (deactivate) {
          const result = await client.query(
            `UPDATE suppliers
             SET active = FALSE, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND company_id = $2
             RETURNING *`,
            [supplierId, context.company_id]
          );
          supplier = result.rows[0];
        } else {
          const input = readSupplierMasterPayload(req.body);
          const duplicate = await client.query(
            `SELECT id FROM suppliers
             WHERE company_id = $1 AND id <> $2
               AND (
                 LOWER(supplier_name) = LOWER($3)
                 OR ($4::TEXT IS NOT NULL AND LOWER(COALESCE(firm_name, '')) = LOWER($4))
               )
             LIMIT 1`,
            [context.company_id, supplierId, input.supplier_name, input.firm_name]
          );
          if (duplicate.rows?.[0]) {
            throw routeError(409, "SUPPLIER_DUPLICATE", "This supplier already exists");
          }
          const result = await client.query(
            `UPDATE suppliers
             SET supplier_name = $3, firm_name = $4, mobile_number = $5,
                 alternate_number = $6, address = $7, city = $8, gst_number = $9,
                 bank_name = $10, account_number = $11, ifsc_code = $12, upi_id = $13,
                 notes = $14, opening_balance = $15, supplier_type = $16, active = $17,
                 whatsapp_number = $18, whatsapp_opt_in = $19, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND company_id = $2
             RETURNING *`,
            [
              supplierId, context.company_id, input.supplier_name, input.firm_name,
              input.mobile_number, input.alternate_number, input.address, input.city,
              input.gst_number, input.bank_name, input.account_number, input.ifsc_code,
              input.upi_id, input.notes, input.opening_balance, input.supplier_type,
              input.active, input.whatsapp_number, input.whatsapp_opt_in,
            ]
          );
          supplier = result.rows[0];
        }
      } else {
        const input = readSupplierMasterPayload(req.body);
        const duplicate = await client.query(
          `SELECT id FROM suppliers
           WHERE company_id = $1
             AND (
               LOWER(supplier_name) = LOWER($2)
               OR ($3::TEXT IS NOT NULL AND LOWER(COALESCE(firm_name, '')) = LOWER($3))
             )
           LIMIT 1`,
          [context.company_id, input.supplier_name, input.firm_name]
        );
        if (duplicate.rows?.[0]) {
          throw routeError(409, "SUPPLIER_DUPLICATE", "This supplier already exists");
        }
        const result = await client.query(
          `INSERT INTO suppliers (
             company_id, supplier_name, firm_name, mobile_number, alternate_number,
             address, city, gst_number, bank_name, account_number, ifsc_code, upi_id,
             notes, opening_balance, supplier_type, active, whatsapp_number, whatsapp_opt_in
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
           ) RETURNING *`,
          [
            context.company_id, input.supplier_name, input.firm_name, input.mobile_number,
            input.alternate_number, input.address, input.city, input.gst_number,
            input.bank_name, input.account_number, input.ifsc_code, input.upi_id,
            input.notes, input.opening_balance, input.supplier_type, input.active,
            input.whatsapp_number, input.whatsapp_opt_in,
          ]
        );
        supplier = result.rows[0];
      }

      const reference = supplierReferencePayload(supplier);
      await client.query(
        `INSERT INTO sync_change_log (
           company_id, branch_id, operational_location_id, assignment_generation,
           entity_type, entity_id, operation_type, entity_version, payload,
           device_id, source_device_id, created_by_user_id, updated_by_user_id,
           idempotency_key, created_at
         ) VALUES (
           $1,$2,NULL,NULL,'supplier',$3,'UPSERT',1,$4::jsonb,
           $5,$5,$6,$6,$7,CURRENT_TIMESTAMP
         )
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          context.company_id,
          context.branch_id,
          String(supplier.id),
          JSON.stringify({
            ...reference,
            source_operation_id: key,
            source_device_id: context.device_id,
            source_user_id: context.user_id,
          }),
          context.device_id,
          context.user_id,
          `supplier:${key}`,
        ]
      );
      const resultPayload = {
        supplier: reference,
        server_entity_version: 1,
        server_updated_at: supplier.updated_at,
      };
      await client.query(
        `INSERT INTO sync_processed_operations (
           operation_id, device_id, company_id, branch_id, operational_location_id,
           assignment_generation, created_by_user_id, source_device_id,
           entity_type, entity_id, result_status, result_payload, processed_at
         ) VALUES (
           $1,$2,$3,$4,NULL,NULL,$5,$2,'supplier',$6,'processed',$7::jsonb,CURRENT_TIMESTAMP
         )`,
        [
          key,
          context.device_id,
          context.company_id,
          context.branch_id,
          context.user_id,
          String(supplier.id),
          JSON.stringify(resultPayload),
        ]
      );
      return reference;
    }, context, key);
  };

  // These three write `opening_balance`, which the account ledger renders directly as a supplier's
  // payable balance — so an unguarded write here restates what the shop owes. `supplier_accounts`
  // is the key the client already gates the Accounts module on.
  use("post", "/api/v3/suppliers", async (req, res, context) => {
    const supplier = await persistSupplierMaster(req, context);
    return res.status(201).json({ supplier, scope: { company_id: context.company_id }, ...serverTimePayload() });
  }, { write: true, permission: "supplier_accounts" });

  use("put", "/api/v3/suppliers/:supplierId", async (req, res, context) => {
    const supplierId = positiveId(req.params.supplierId);
    if (!supplierId) throw routeError(400, "SUPPLIER_REQUIRED", "A supplier is required");
    const supplier = await persistSupplierMaster(req, context, supplierId);
    return res.json({ supplier, scope: { company_id: context.company_id }, ...serverTimePayload() });
  }, { write: true, permission: "supplier_accounts" });

  use("delete", "/api/v3/suppliers/:supplierId", async (req, res, context) => {
    const supplierId = positiveId(req.params.supplierId);
    if (!supplierId) throw routeError(400, "SUPPLIER_REQUIRED", "A supplier is required");
    const supplier = await persistSupplierMaster(req, context, supplierId, true);
    return res.json({ supplier, scope: { company_id: context.company_id }, ...serverTimePayload() });
  }, { write: true, permission: "supplier_accounts" });

  // Decides what a terminal may sell and at what rate. `inventory` is the key the shipped client
  // gates the Products module on, and this row is the per-location half of that master. It is
  // looser than `server.js` on one field: changing `products.selling_rate` there needs the
  // Owner/Admin rate-manager role, so an Inventory Manager holding `inventory` can set a POS rate
  // here that they could not set on the product. Narrowing that needs a second authority on the
  // rate field, not a broader key on the whole route.
  use("put", "/api/v3/location-products/:productId", async (req, res, context) => {
    const productId = positiveId(req.params.productId);
    if (!productId) throw routeError(400, "PRODUCT_REQUIRED", "A product is required");
    const key = requiredIdempotencyKey(req.body);
    const saved = await withTransaction(database, async (client) => {
      const prior = await client.query(
        `SELECT olp.*
         FROM sync_change_log scl
         JOIN operational_location_products olp
           ON olp.operational_location_id = scl.operational_location_id
          AND scl.entity_id = olp.operational_location_id::TEXT || ':' ||
              (SELECT p.global_id FROM products p WHERE p.id = olp.product_id)
         WHERE scl.company_id = $1
           AND scl.branch_id = $2
           AND scl.operational_location_id = $3
           AND scl.entity_type = 'location_product'
           AND scl.payload->>'source_operation_id' = $4
         ORDER BY scl.change_id DESC
         LIMIT 1`,
        [context.company_id, context.branch_id, context.operational_location_id, key]
      );
      if (prior.rows?.[0]) return prior.rows[0];
      const result = await client.query(
        `INSERT INTO operational_location_products
           (company_id, branch_id, operational_location_id, product_id, enabled, pos_available,
            selling_rate, reorder_level, effective_from, updated_by)
         SELECT $1, $2, $3, p.id, $5, $6, $7, $8, CURRENT_TIMESTAMP, $9
         FROM products p WHERE p.id = $4 AND p.company_id = $1
         ON CONFLICT (operational_location_id, product_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           pos_available = EXCLUDED.pos_available,
           selling_rate = EXCLUDED.selling_rate,
           reorder_level = EXCLUDED.reorder_level,
           updated_by = EXCLUDED.updated_by,
           updated_at = CURRENT_TIMESTAMP
         WHERE (
           operational_location_products.enabled,
           operational_location_products.pos_available,
           operational_location_products.selling_rate,
           operational_location_products.reorder_level
         ) IS DISTINCT FROM (
           EXCLUDED.enabled,
           EXCLUDED.pos_available,
           EXCLUDED.selling_rate,
           EXCLUDED.reorder_level
         )
         RETURNING *`,
        [
          context.company_id,
          context.branch_id,
          context.operational_location_id,
          productId,
          req.body.enabled !== false,
          req.body.pos_available !== false,
          req.body.selling_rate == null ? null : Number(req.body.selling_rate),
          Math.max(0, Number(req.body.reorder_level || 0)),
          context.user_id,
        ]
      );
      if (result.rows?.[0]) return result.rows[0];
      const current = await client.query(
        `SELECT * FROM operational_location_products
         WHERE company_id = $1 AND branch_id = $2
           AND operational_location_id = $3 AND product_id = $4`,
        [context.company_id, context.branch_id, context.operational_location_id, productId]
      );
      if (!current.rows?.[0]) {
        throw routeError(404, "PRODUCT_NOT_FOUND", "Product does not belong to this company");
      }
      return current.rows[0];
    }, context, key);
    return res.json({ product: saved, scope: context, ...serverTimePayload() });
  }, { write: true, permission: "inventory" });

  use("get", "/api/v3/purchase-orders", async (_req, res, context) => {
    const result = await database.query(
      `SELECT po.*, COALESCE(json_agg(poi ORDER BY poi.id) FILTER (WHERE poi.id IS NOT NULL), '[]') AS items
       FROM purchase_orders po
       LEFT JOIN purchase_order_items poi ON poi.purchase_order_id = po.id
       WHERE po.company_id = $1 AND po.branch_id = $2 AND po.operational_location_id = $3
       GROUP BY po.id ORDER BY po.order_date DESC, po.id DESC`,
      [context.company_id, context.branch_id, context.operational_location_id]
    );
    return res.json({ scope: context, purchase_orders: result.rows, ...serverTimePayload() });
  });

  // The three purchase-pipeline writes below all take `purchases`, the key the client gates the
  // Purchases module on and the one the seeded roles deny a Cashier outright. There is no non-v3
  // equivalent to copy from — `purchase_orders`, `goods_receipts` and `supplier_bills` exist only
  // in this protocol — so the key is chosen by what the row commits the shop to: an order placed
  // with a supplier, the stock received against it, and the invoice that becomes payable.
  use("post", "/api/v3/purchase-orders", async (req, res, context) => {
    const key = requiredIdempotencyKey(req.body);
    const supplierId = positiveId(req.body.supplier_id);
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!supplierId || items.length === 0) {
      throw routeError(400, "PURCHASE_ORDER_INCOMPLETE", "Supplier and at least one item are required");
    }
    const saved = await withTransaction(database, async (client) => {
      const existing = await client.query("SELECT * FROM purchase_orders WHERE idempotency_key = $1", [key]);
      if (existing.rows?.[0]) return existing.rows[0];
      const header = await client.query(
        `INSERT INTO purchase_orders
          (global_id, company_id, branch_id, operational_location_id, supplier_id, order_number,
           order_date, status, created_by, source_device_id, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date,CURRENT_DATE),$8,$9,$10,$11)
         RETURNING *`,
        [
          cleanText(req.body.global_id) || crypto.randomUUID(),
          context.company_id,
          context.branch_id,
          context.operational_location_id,
          supplierId,
          cleanText(req.body.order_number) || `PO-${Date.now()}`,
          req.body.order_date || null,
          cleanText(req.body.status || "DRAFT").toUpperCase(),
          context.user_id,
          context.device_id,
          key,
        ]
      );
      for (const item of items) {
        const productId = positiveId(item.product_id);
        const quantity = positiveNumber(item.ordered_quantity);
        if (!productId || !quantity) throw routeError(400, "INVALID_PURCHASE_ITEM", "Every purchase item needs a product and positive quantity");
        await client.query(
          `INSERT INTO purchase_order_items
            (purchase_order_id, product_id, ordered_quantity, expected_rate, unit)
           VALUES ($1,$2,$3,$4,$5)`,
          [header.rows[0].id, productId, quantity, item.expected_rate ?? null, cleanText(item.unit, 30) || null]
        );
      }
      return header.rows[0];
    }, context, key);
    return res.status(201).json({ purchase_order: saved, scope: context, ...serverTimePayload() });
  }, { write: true, permission: "purchases" });

  use("get", "/api/v3/goods-receipts", async (_req, res, context) => {
    const result = await database.query(
      `SELECT gr.*, COALESCE(json_agg(gri ORDER BY gri.id) FILTER (WHERE gri.id IS NOT NULL), '[]') AS items
       FROM goods_receipts gr
       LEFT JOIN goods_receipt_items gri ON gri.goods_receipt_id = gr.id
       WHERE gr.company_id = $1 AND gr.branch_id = $2 AND gr.operational_location_id = $3
       GROUP BY gr.id ORDER BY gr.received_at DESC, gr.id DESC`,
      [context.company_id, context.branch_id, context.operational_location_id]
    );
    return res.json({ scope: context, goods_receipts: result.rows, ...serverTimePayload() });
  });

  use("post", "/api/v3/goods-receipts", async (req, res, context) => {
    const key = requiredIdempotencyKey(req.body);
    const supplierId = positiveId(req.body.supplier_id);
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!supplierId || items.length === 0) {
      throw routeError(400, "GOODS_RECEIPT_INCOMPLETE", "Supplier and received items are required");
    }
    const saved = await withTransaction(database, async (client) => {
      const existing = await client.query("SELECT * FROM goods_receipts WHERE idempotency_key = $1", [key]);
      if (existing.rows?.[0]) return existing.rows[0];
      const header = await client.query(
        `INSERT INTO goods_receipts
          (global_id, purchase_order_id, company_id, branch_id, operational_location_id,
           supplier_id, grn_number, received_at, status, received_by, receiving_device_id, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamp,CURRENT_TIMESTAMP),'RECEIVED',$9,$10,$11)
         RETURNING *`,
        [
          cleanText(req.body.global_id) || crypto.randomUUID(),
          positiveId(req.body.purchase_order_id),
          context.company_id,
          context.branch_id,
          context.operational_location_id,
          supplierId,
          cleanText(req.body.grn_number) || `GRN-${Date.now()}`,
          req.body.received_at || null,
          context.user_id,
          context.device_id,
          key,
        ]
      );
      for (const item of items) {
        const productId = positiveId(item.product_id);
        const quantity = positiveNumber(item.received_quantity);
        const lotGlobalId = cleanText(item.lot_global_id) || crypto.randomUUID();
        if (!productId || !quantity) throw routeError(400, "INVALID_RECEIPT_ITEM", "Every receipt item needs a product and positive quantity");
        const receiptItem = await client.query(
          `INSERT INTO goods_receipt_items
            (goods_receipt_id, purchase_order_item_id, product_id, received_quantity, cost_rate, lot_global_id)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [header.rows[0].id, positiveId(item.purchase_order_item_id), productId, quantity, item.cost_rate ?? null, lotGlobalId]
        );
        const lot = await client.query(
          `INSERT INTO inventory_batches
            (global_id, product_id, batch_no, purchase_qty, remaining_qty, purchase_rate,
             effective_cost_per_unit, supplier_id, supplier_name, branch_id, company_id,
             operational_location_id, purchase_date, batch_status, stock_source)
           SELECT $1,$2,$3,$4,$4,$5,$5,$6,s.supplier_name,$7,$8,$9,CURRENT_DATE,'ACTIVE','GRN'
           FROM suppliers s WHERE s.id = $6 AND s.company_id = $8
           RETURNING id`,
          [
            lotGlobalId,
            productId,
            cleanText(item.batch_no) || `GRN-${header.rows[0].id}-${receiptItem.rows[0].id}`,
            quantity,
            item.cost_rate ?? null,
            supplierId,
            context.branch_id,
            context.company_id,
            context.operational_location_id,
          ]
        );
        if (!lot.rows?.[0]) throw routeError(422, "SUPPLIER_SCOPE_MISMATCH", "Supplier does not belong to this company");
        await client.query(
          `INSERT INTO stock_transactions
            (product_id, quantity, transaction_type, remarks, user_id, branch_id, company_id, operational_location_id)
           VALUES ($1,$2,'GRN_RECEIPT',$3,$4,$5,$6,$7)`,
          [productId, quantity, `GRN ${header.rows[0].grn_number}`, context.user_id, context.branch_id, context.company_id, context.operational_location_id]
        );
      }
      return header.rows[0];
    }, context, key);
    return res.status(201).json({ goods_receipt: saved, scope: context, ...serverTimePayload() });
  }, { write: true, permission: "purchases" });

  use("get", "/api/v3/supplier-bills", async (_req, res, context) => {
    const result = await database.query(
      `SELECT * FROM supplier_bills
       WHERE company_id = $1 AND branch_id = $2 AND operational_location_id = $3
       ORDER BY bill_date DESC, id DESC`,
      [context.company_id, context.branch_id, context.operational_location_id]
    );
    return res.json({ scope: context, supplier_bills: result.rows, ...serverTimePayload() });
  });

  use("post", "/api/v3/supplier-bills", async (req, res, context) => {
    const key = requiredIdempotencyKey(req.body);
    const supplierId = positiveId(req.body.supplier_id);
    if (!supplierId || !req.body.bill_date || Number(req.body.total_amount) < 0) {
      throw routeError(400, "SUPPLIER_BILL_INCOMPLETE", "Supplier, bill date, and a non-negative total are required");
    }
    const result = await database.query(
      `INSERT INTO supplier_bills
        (global_id, company_id, branch_id, operational_location_id, supplier_id,
         supplier_invoice_number, bill_date, total_amount, status, idempotency_key, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
       RETURNING *`,
      [
        cleanText(req.body.global_id) || crypto.randomUUID(),
        context.company_id,
        context.branch_id,
        context.operational_location_id,
        supplierId,
        cleanText(req.body.supplier_invoice_number, 120) || null,
        req.body.bill_date,
        Number(req.body.total_amount),
        cleanText(req.body.status || "OPEN").toUpperCase(),
        key,
        context.user_id,
      ]
    );
    return res.status(201).json({ supplier_bill: result.rows[0], scope: context, ...serverTimePayload() });
  }, { write: true, permission: "purchases" });

  use("get", "/api/v3/payment-allocations", async (_req, res, context) => {
    const result = await database.query(
      `SELECT * FROM payment_allocations
       WHERE company_id = $1
         AND (payment_origin_location_id = $2 OR target_operational_location_id = $2)
       ORDER BY created_at DESC, id DESC`,
      [context.company_id, context.operational_location_id]
    );
    return res.json({ scope: context, payment_allocations: result.rows, ...serverTimePayload() });
  });

  // Two-sided, so the key is read from the body rather than fixed — see `paymentAllocationPermissions`.
  use("post", "/api/v3/payment-allocations", async (req, res, context) => {
    const key = requiredIdempotencyKey(req.body);
    const existing = await database.query(
      "SELECT * FROM payment_allocations WHERE idempotency_key = $1",
      [key]
    );
    if (existing.rows?.[0]) {
      return res.json({ payment_allocation: existing.rows[0], scope: context, ...serverTimePayload() });
    }
    const targetBranchId = positiveId(req.body.target_branch_id);
    const targetLocationId = positiveId(req.body.target_operational_location_id);
    if (!targetBranchId || !targetLocationId) {
      throw routeError(400, "PAYMENT_ALLOCATION_INCOMPLETE", "Target branch and location are required");
    }
    await validateLocation(database, context.company_id, targetBranchId, targetLocationId);
    const allocation = await validatePaymentAllocation(database, context, req.body);
    const result = await database.query(
      `INSERT INTO payment_allocations
        (company_id, payment_entity_type, payment_entity_id, payment_origin_branch_id,
         payment_origin_location_id, target_entity_type, target_entity_id, target_branch_id,
         target_operational_location_id, allocated_amount, idempotency_key, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
       RETURNING *`,
      [
        context.company_id,
        allocation.sourceType,
        String(allocation.sourceId),
        context.branch_id,
        context.operational_location_id,
        allocation.targetType,
        String(allocation.targetId),
        targetBranchId,
        targetLocationId,
        allocation.amount,
        key,
        context.user_id,
      ]
    );
    return res.status(201).json({ payment_allocation: result.rows[0], scope: context, ...serverTimePayload() });
  }, { write: true, permission: paymentAllocationPermissions });

  // Both transfer writes take `inventory`. Creating a transfer reserves source stock and the action
  // route moves `inventory_batches.remaining_qty` between locations, opening and closing lots as it
  // goes; that is stock movement, which is what the seeded Inventory Manager role exists to hold.
  // The in-handler scope check already refuses an action from the wrong end of a transfer, but it
  // asks where the device is, never what the person may do.
  use("post", "/api/v3/transfers", async (req, res, context) => {
    const key = requiredIdempotencyKey(req.body);
    const transferScope = await validateTransferScope(database, context, req.body);
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (items.length === 0) throw routeError(400, "TRANSFER_ITEMS_REQUIRED", "At least one transfer item is required");
    const saved = await withTransaction(database, async (client) => {
      const existing = await client.query("SELECT * FROM inventory_transfers WHERE idempotency_key = $1", [key]);
      const replayed = replayedForCompany(existing.rows?.[0], context);
      if (replayed) return replayed;
      const transfer = await client.query(
        `INSERT INTO inventory_transfers
          (global_id, company_id, source_branch_id, source_operational_location_id,
           destination_branch_id, destination_operational_location_id, initiation_mode,
           transfer_number, status, idempotency_key, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'DRAFT',$9,$10) RETURNING *`,
        [
          cleanText(req.body.global_id) || crypto.randomUUID(),
          context.company_id,
          transferScope.source.branch_id,
          transferScope.source.operational_location_id,
          transferScope.destination.branch_id,
          transferScope.destination.operational_location_id,
          transferScope.mode,
          cleanText(req.body.transfer_number) || `TR-${Date.now()}`,
          key,
          context.user_id,
        ]
      );
      for (const item of items) {
        const quantity = positiveNumber(item.requested_quantity);
        // The desktop names products and lots by their snapshot ids (`product-12`, a uuid global
        // id, `inventory-lot-42`), so these are resolved within the company, never parsed.
        // Verified even when numeric: a request line (no lot) has no later query that would notice
        // a product belonging to another company.
        const productId = await resolveEntityReference(
          client, "product", item.product_id, context.company_id, { verifyNumeric: true }
        );
        const lotNamed = cleanText(item.source_lot_id) !== "";
        const lotId = lotNamed
          ? await resolveEntityReference(client, "lot", item.source_lot_id, context.company_id)
          : null;
        if (!quantity || !productId) {
          throw routeError(400, "INVALID_TRANSFER_ITEM", "Transfer items require a product and a positive quantity");
        }
        // A lot that was named but cannot be found is not "no lot": reading it as a request would
        // turn a consignment of named crates into one the other side has to choose for.
        if (lotNamed && !lotId) {
          throw routeError(409, "TRANSFER_STOCK_UNAVAILABLE", "Requested source stock is not available");
        }

        // A branch asking another branch for stock names the product and the quantity, and not the
        // crate -- because the crate belongs to the other branch and this device deliberately
        // cannot see it. The branch that holds the fruit chooses which crates to send when it
        // approves. See migration 013 and docs/stock-distribution-decision.md.
        //
        // Only a *request* may leave the crate open. When this location is the source it is sending
        // its own stock, it can see its own lots, and naming one is both possible and required --
        // otherwise a warehouse could dispatch "10 kg of apples" with nothing saying which apples,
        // and the cost that travels with the fruit would be a guess.
        if (!lotId) {
          if (transferScope.mode !== "DESTINATION_REQUESTED") {
            throw routeError(
              400,
              "SOURCE_LOT_REQUIRED",
              "Stock being sent must name the lot it is coming from"
            );
          }
          await client.query(
            `INSERT INTO inventory_transfer_items
              (transfer_id, product_id, source_lot_id, requested_quantity)
             VALUES ($1,$2,NULL,$3)`,
            [transfer.rows[0].id, productId, quantity]
          );
          continue;
        }

        const available = await client.query(
          `SELECT ib.id, ib.product_id,
                  GREATEST(ib.remaining_qty - COALESCE(SUM(sr.quantity) FILTER (WHERE sr.status = 'ACTIVE'), 0), 0) AS available
           FROM inventory_batches ib
           LEFT JOIN stock_reservations sr ON sr.inventory_batch_id = ib.id
           WHERE ib.id = $1 AND ib.product_id = $2 AND ib.company_id = $3
             AND ib.branch_id = $4 AND ib.operational_location_id = $5
           GROUP BY ib.id, ib.product_id`,
          [lotId, productId, context.company_id, transferScope.source.branch_id, transferScope.source.operational_location_id]
        );
        if (!available.rows?.[0] || Number(available.rows[0].available) < quantity) {
          throw routeError(409, "TRANSFER_STOCK_UNAVAILABLE", "Requested source stock is not available");
        }
        await client.query(
          `INSERT INTO inventory_transfer_items
            (transfer_id, product_id, source_lot_id, requested_quantity, original_cost_rate)
           SELECT $1,$2,$3,$4,effective_cost_per_unit FROM inventory_batches WHERE id = $3`,
          [transfer.rows[0].id, productId, lotId, quantity]
        );
      }
      return transfer.rows[0];
    }, context, key);
    return res.status(201).json({ transfer: saved, scope: context, ...serverTimePayload() });
  }, { write: true, permission: "inventory" });

  use("post", "/api/v3/transfers/:transferId/actions/:action", async (req, res, context) => {
    // The desktop posts the transfer's global id (a uuid); older callers post the numeric id. Only
    // a plain number is an id -- anything else is looked up by global id, so `7e1c...` can never be
    // read as transfer #7.
    const transferReference = cleanText(req.params.transferId);
    const transferId = positiveId(transferReference);
    const action = cleanText(req.params.action).toLowerCase();
    const key = requiredIdempotencyKey(req.body);
    if (!transferReference) throw routeError(400, "TRANSFER_REQUIRED", "A transfer is required");
    const saved = await withTransaction(database, async (client) => {
      const existingEvent = await client.query(
        `SELECT t.* FROM inventory_transfer_events e
         JOIN inventory_transfers t ON t.id = e.transfer_id
         WHERE e.idempotency_key = $1`,
        [key]
      );
      const replayed = replayedForCompany(existingEvent.rows?.[0], context);
      if (replayed) return replayed;
      const locked = transferId
        ? await client.query(
          "SELECT * FROM inventory_transfers WHERE id = $1 AND company_id = $2 FOR UPDATE",
          [transferId, context.company_id]
        )
        : await client.query(
          "SELECT * FROM inventory_transfers WHERE global_id = $1 AND company_id = $2 FOR UPDATE",
          [transferReference, context.company_id]
        );
      const transfer = locked.rows?.length === 1 ? locked.rows[0] : null;
      if (!transfer || Number(transfer.company_id) !== context.company_id) {
        throw routeError(404, "TRANSFER_NOT_FOUND", "Transfer was not found");
      }
      // Mirrored by SOURCE_ACTIONS in frontend/src/local/stockDistribution.js (a test pins the two
      // lists). `cancel` is the source's, with one exception: a DRAFT is withdrawn by whichever side
      // wrote it, so a DESTINATION_REQUESTED draft belongs to the shop that asked. Cancelling an
      // approved consignment releases stock the source holds, so that stays with the source.
      const sourceActions = ["submit", "approve", "reject", "dispatch", "return", "source_receive", "close", "cancel"];
      const requesterWithdrawsDraft =
        action === "cancel" &&
        cleanText(transfer.status).toUpperCase() === "DRAFT" &&
        cleanText(transfer.initiation_mode).toUpperCase() === "DESTINATION_REQUESTED";
      const sourceSide = sourceActions.includes(action) && !requesterWithdrawsDraft;
      const requiredLocation = sourceSide
        ? Number(transfer.source_operational_location_id)
        : Number(transfer.destination_operational_location_id);
      if (requiredLocation !== context.operational_location_id) {
        throw routeError(403, "TRANSFER_ACTION_SCOPE_REJECTED", "This device location cannot perform the requested transfer action");
      }
      const nextStatus = nextTransferStatus(transfer.status, action);
      if (!nextStatus) {
        throw routeError(409, "INVALID_TRANSFER_TRANSITION", `Cannot ${action} a transfer in ${transfer.status}`);
      }
      const movements = await applyTransferStockEffect(client, transfer, action, req.body, context, key);
      const updated = await client.query(
        `UPDATE inventory_transfers SET status = $2, state_version = state_version + 1,
           approved_by = CASE WHEN $3 = 'approve' THEN $4 ELSE approved_by END,
           updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND state_version = $5 RETURNING *`,
        [transfer.id, nextStatus, action, context.user_id, transfer.state_version]
      );
      if (!updated.rows?.[0]) throw routeError(409, "STALE_TRANSFER_STATE", "Transfer state changed; refresh before retrying");
      const eventRow = await client.query(
        `INSERT INTO inventory_transfer_events
          (transfer_id, event_type, from_status, to_status, quantity_details, notes,
           user_id, device_id, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id`,
        [
          transfer.id,
          action.toUpperCase(),
          transfer.status,
          nextStatus,
          JSON.stringify(jsonValue(req.body.quantity_details)),
          cleanText(req.body.notes, 1000) || null,
          context.user_id,
          context.device_id,
          key,
        ]
      );

      // The ledger, last, inside the same transaction: a transfer is not a sale, so the value
      // moves between stock and Stock in Transit and nothing is earned. `receive` can happen in
      // parts, so the event row's id is what keeps one receipt's voucher apart from the next.
      if (Array.isArray(movements) && movements.length > 0) {
        const dispatching = action === "dispatch";
        const atSource = dispatching || action === "source_receive";
        const postingContext = {
          companyId: transfer.company_id,
          branchId: atSource ? transfer.source_branch_id : transfer.destination_branch_id,
          operationalLocationId: atSource
            ? transfer.source_operational_location_id
            : transfer.destination_operational_location_id,
          transactionDate: indiaBusinessDateKey(),
          idempotencyKey: key,
          narration: `Transfer ${transfer.transfer_number} ${action}`,
          createdBy: context.user_id,
        };
        const ledgerEvent = `${action.toUpperCase()}:${eventRow.rows?.[0]?.id ?? key}`;
        const posting = dispatching
          ? await postStockTransferDispatch(client, {
              transferId: transfer.id,
              movements,
              event: ledgerEvent,
              context: postingContext,
            })
          : await postStockTransferReceipt(client, {
              transferId: transfer.id,
              movements,
              event: ledgerEvent,
              context: postingContext,
            });
        if (posting.error) {
          throw routeError(500, posting.code || "LEDGER_POSTING_FAILED", posting.error);
        }
      }
      return updated.rows[0];
    }, context, key);
    return res.json({ transfer: saved, scope: context, ...serverTimePayload() });
  }, { write: true, permission: "inventory" });

  // Where this counter may send stock.
  //
  // Composing a consignment needs the list of other places in the business, and the only endpoint
  // that had one was `/api/v3/admin/scope-management`, which is Owner/Admin gated. A warehouse
  // manager is not necessarily an admin -- the maintainer's own staff hold more than one job, and
  // the person who buys the fruit may also be the person who sends it out -- so gating the
  // destination list on admin would have made the feature unreachable for exactly the role that
  // needs it.
  //
  // It carries no stock, no money and no customer: location names within a company the caller is
  // already authenticated into. The device's own location is excluded because a transfer to itself
  // is refused anyway (TRANSFER_LOCATIONS_IDENTICAL), and offering it would be a button that only
  // ever produces an error.
  use("get", "/api/v3/transfers/destinations", async (req, res, context) => {
    const result = await database.query(
      `SELECT ol.id AS operational_location_id, ol.branch_id, ol.location_name, ol.location_code,
              ol.location_type, ol.is_default, b.branch_name
       FROM operational_locations ol
       JOIN branches b ON b.id = ol.branch_id AND b.company_id = ol.company_id
       WHERE ol.company_id = $1
         AND ol.active = TRUE
         AND b.active IS DISTINCT FROM FALSE
         AND ol.id <> $2
       ORDER BY b.branch_name, ol.is_default DESC, ol.location_name`,
      [context.company_id, context.operational_location_id]
    );
    return res.json({ destinations: result.rows, scope: context, ...serverTimePayload() });
  });

  use("get", "/api/v3/transfers", async (req, res, context) => {
    const consolidated = String(req.query.scope || "").toUpperCase() === "ALL_LOCATIONS";
    if (consolidated && !canUseConsolidatedReports(context)) {
      throw routeError(403, "CONSOLIDATED_PERMISSION_REQUIRED", "Consolidated transfer access is not permitted");
    }
    const params = consolidated
      ? [context.company_id]
      : [context.company_id, context.operational_location_id];
    const filter = consolidated
      ? "t.company_id = $1"
      : "t.company_id = $1 AND (t.source_operational_location_id = $2 OR t.destination_operational_location_id = $2)";
    const result = await database.query(
      `SELECT t.*, sl.location_name AS source_location_name, dl.location_name AS destination_location_name,
              COALESCE(items.lines, '[]'::jsonb) AS items,
              COALESCE(items.unallocated, 0) AS unallocated_line_count
       FROM inventory_transfers t
       JOIN operational_locations sl ON sl.id = t.source_operational_location_id
       JOIN operational_locations dl ON dl.id = t.destination_operational_location_id
       -- The lines travel with the board because a request names products rather than lots, and the
       -- branch being asked cannot choose which crates to send without seeing what was asked for.
       -- LEFT JOIN, and the aggregate is over a LEFT JOIN to products too: a line whose product row
       -- is missing must still appear, or a consignment would silently show fewer lines than it has.
       LEFT JOIN LATERAL (
         SELECT JSONB_AGG(
                  JSONB_BUILD_OBJECT(
                    'id', ti.id,
                    'product_id', ti.product_id,
                    'product_name', p.product_name,
                    'unit', p.unit,
                    'source_lot_id', ti.source_lot_id,
                    'requested_quantity', ti.requested_quantity,
                    'approved_quantity', ti.approved_quantity,
                    'dispatched_quantity', ti.dispatched_quantity,
                    'received_quantity', ti.received_quantity
                  ) ORDER BY ti.id
                ) AS lines,
                COUNT(*) FILTER (WHERE ti.source_lot_id IS NULL) AS unallocated
         FROM inventory_transfer_items ti
         LEFT JOIN products p ON p.id = ti.product_id
         WHERE ti.transfer_id = t.id
       ) items ON TRUE
       WHERE ${filter} ORDER BY t.created_at DESC, t.id DESC`,
      params
    );
    return res.json({ scope: consolidated ? "ALL_LOCATIONS" : context, transfers: result.rows, ...serverTimePayload() });
  });

  use("get", "/api/v3/reports/consolidated", async (req, res, context) => {
    if (!canUseConsolidatedReports(context)) {
      throw routeError(403, "CONSOLIDATED_PERMISSION_REQUIRED", "A permitted Owner reporting device is required");
    }
    const requested = cleanText(req.query.operational_location_ids, 2000)
      .split(",")
      .map(positiveId)
      .filter(Boolean);
    const authorized = await database.query(
      `SELECT DISTINCT ol.id, ol.branch_id, ol.location_name, b.branch_name
       FROM staff_location_assignments sla
       JOIN operational_locations ol ON ol.id = sla.operational_location_id AND ol.active = TRUE
       JOIN branches b ON b.id = ol.branch_id AND b.active = TRUE
       WHERE sla.user_id = $1 AND sla.company_id = $2 AND sla.active = TRUE
       ORDER BY b.branch_name, ol.location_name`,
      [context.user_id, context.company_id]
    );
    const allowed = new Set(authorized.rows.map((row) => Number(row.id)));
    const selected = requested.length ? requested : [...allowed];
    if (selected.length === 0 || selected.some((id) => !allowed.has(id))) {
      throw routeError(403, "REPORT_SCOPE_REJECTED", "Report includes an unauthorized operational location");
    }
    const result = await database.query(
      `SELECT ol.id AS operational_location_id, ol.location_name, b.id AS branch_id, b.branch_name,
              COALESCE(inv.available_quantity, 0) AS available_quantity,
              COALESCE(inv.stock_value, 0) AS stock_value,
              COALESCE(sa.sales_total, 0) AS sales_total,
              COALESCE(pu.purchase_total, 0) AS purchase_total
       FROM operational_locations ol
       JOIN branches b ON b.id = ol.branch_id
       LEFT JOIN (
         SELECT operational_location_id, SUM(GREATEST(remaining_qty, 0)) AS available_quantity,
                SUM(GREATEST(remaining_qty, 0) * COALESCE(effective_cost_per_unit, purchase_rate, 0)) AS stock_value
         FROM inventory_batches WHERE company_id = $1 GROUP BY operational_location_id
       ) inv ON inv.operational_location_id = ol.id
       LEFT JOIN (
         SELECT operational_location_id, SUM(total_amount) AS sales_total
         FROM sales WHERE company_id = $1 GROUP BY operational_location_id
       ) sa ON sa.operational_location_id = ol.id
       LEFT JOIN (
         SELECT operational_location_id, SUM(total_amount) AS purchase_total
         FROM purchases WHERE company_id = $1 GROUP BY operational_location_id
       ) pu ON pu.operational_location_id = ol.id
       WHERE ol.company_id = $1 AND ol.id = ANY($2::int[])
       ORDER BY b.branch_name, ol.location_name`,
      [context.company_id, selected]
    );
    const totals = result.rows.reduce(
      (sum, row) => ({
        available_quantity: sum.available_quantity + Number(row.available_quantity || 0),
        stock_value: sum.stock_value + Number(row.stock_value || 0),
        sales_total: sum.sales_total + Number(row.sales_total || 0),
        purchase_total: sum.purchase_total + Number(row.purchase_total || 0),
      }),
      { available_quantity: 0, stock_value: 0, sales_total: 0, purchase_total: 0 }
    );
    return res.json({
      scope: {
        type: selected.length === allowed.size ? "ALL_LOCATIONS" : "SELECTED_LOCATIONS",
        operational_location_ids: selected,
        label: selected.length === allowed.size ? "All Branches and Locations — Company Consolidated" : "Selected Locations Consolidated",
      },
      locations: result.rows,
      totals,
      ...serverTimePayload(),
    });
  });

  use("post", "/api/v3/admin/staff-assignments/preview", async (req, res, context) => {
    const preview = await validateAssignmentPreview(database, context, req.body, "staff");
    return res.json({ preview, ...serverTimePayload() });
  });

  use("post", "/api/v3/admin/device-assignments/preview", async (req, res, context) => {
    const preview = await validateAssignmentPreview(database, context, req.body, "device");
    return res.json({ preview, ...serverTimePayload() });
  });

  registerScopeManagementRoutes({ use, database, serverTimePayload });
};

module.exports = {
  TRANSFER_TRANSITIONS,
  canManageAssignments,
  canUseConsolidatedReports,
  nextTransferStatus,
  applyTransferStockEffect,
  paymentAllocationPermissions,
  positiveId,
  readSupplierMasterPayload,
  resolveEntityReference,
  registerOperationalV3Routes,
  supplierReferencePayload,
  validateAssignmentPreview,
  validatePaymentAllocation,
  validateTransferScope,
};
