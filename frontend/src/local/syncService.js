import axios from "axios";
import { bootstrapProtocolFor } from "./referenceBootstrapDecision.js";
import { optionalSessionAuthHeaders } from "./authHeaders";
import { SESSION_FAILURE_KINDS, classifySessionFailure } from "./sessionExpiry";
import { checkFroozBackendHealth, getConnectivitySnapshot } from "./connectivityService";
import { isTauriRuntime } from "./localDatabase";
import { currentDevicePlatform } from "./mobileGateway.js";
import { repositories } from "./repositories";
import { classifySyncError } from "./syncClassification";
import { createSingleFlight } from "./syncSingleFlight.js";
import { purchaseReplayBody, runPushCycle, runPushThenPull } from "./syncPushCycle.js";
import { suppliersCreatedByReplay } from "./offlineSupplier.js";
import { canonicalizeCloudApiUrl, isHostedCloudOrigin } from "./cloudOrigins.js";
import {
  authoritativeUtcNowIso,
  checkRailwayServerTime,
  getTimeDiagnostics,
  markServerTimeOffline,
  observeServerTime,
} from "./serverTime";

// One cycle at a time; a forced request that finds one running gets one more after it (syncSingleFlight.js).
const syncFlight = createSingleFlight();
let backoffMs = 2000;
let lastStatus = {
  online: false,
  syncing: false,
  lastError: "",
  lastPushAt: "",
  lastPullAt: "",
  lastPushResult: "",
  lastSuccessfulSyncAt: "",
  currentCursor: "",
  pendingOperations: 0,
  failedOperations: 0,
  conflictOperations: 0,
  failedOperationDetails: [],
  apiUrl: "",
  backendUrl: "",
  lastFailureKind: "",
  lastHttpStatus: null,
  syncStage: "",
  syncProgressDone: 0,
  syncProgressTotal: 0,
  canonicalIdentity: null,
  // Whether the last `syncNow` cycle finished its pull. Read it from that call's result.
  pullCompleted: false,
  timeDiagnostics: getTimeDiagnostics(),
};

const clampBackoff = () => {
  backoffMs = Math.min(backoffMs * 2, 60_000);
};

const resetBackoff = () => {
  backoffMs = 2000;
};

const withTimeout = (timeoutMs = 10000) => ({
  timeout: timeoutMs,
});

const normalizeApiUrl = (apiUrl) => String(apiUrl || "").replace(/\/$/, "");
// The production cloud's address, its retired addresses and `canonicalizeCloudApiUrl` are shared
// with App.jsx through cloudOrigins.js, so the two can never name different clouds.

const endpointUrl = (apiUrl, path) => `${normalizeApiUrl(apiUrl)}${path}`;

const getCurrentOrigin = () => {
  if (typeof window === "undefined" || !window.location) return "";
  return normalizeApiUrl(window.location.origin || `${window.location.protocol}//${window.location.host}`);
};

const readSavedApiConfig = () => {
  const defaults = {
    mode: String(import.meta.env.VITE_API_MODE || "HYBRID").trim().toUpperCase(),
    companyId: String(import.meta.env.VITE_COMPANY_ID || "").trim(),
    branchId: String(import.meta.env.VITE_BRANCH_ID || "1").trim(),
    subBranchId: String(import.meta.env.VITE_SUB_BRANCH_ID || "").trim(),
    deviceId: String(import.meta.env.VITE_DEVICE_ID || "").trim(),
    deviceName: String(import.meta.env.VITE_DEVICE_NAME || "").trim(),
    // No configured cloud URL means no cloud target. It must never mean "use production".
    cloudApiUrl: canonicalizeCloudApiUrl(import.meta.env.VITE_CLOUD_API_URL || ""),
    branchLanApiUrl: normalizeApiUrl(import.meta.env.VITE_BRANCH_LAN_API_URL || ""),
    customApiUrl: normalizeApiUrl(import.meta.env.VITE_CUSTOM_API_URL || ""),
  };
  if (typeof window === "undefined" || !window.localStorage) return defaults;
  try {
    const saved = JSON.parse(window.localStorage.getItem("froozerp.apiConfig") || "{}") || {};
    if (isHostedCloudOrigin()) {
      return {
        ...defaults,
        ...saved,
        mode: "CLOUD_PRODUCTION",
        cloudApiUrl: getCurrentOrigin(),
      };
    }
    return { ...defaults, ...saved, cloudApiUrl: canonicalizeCloudApiUrl(saved.cloudApiUrl || defaults.cloudApiUrl) };
  } catch {
    return isHostedCloudOrigin()
      ? { ...defaults, mode: "CLOUD_PRODUCTION", cloudApiUrl: getCurrentOrigin() }
      : defaults;
  }
};

const cloudAccessDisabledByOwner = () => {
  const config = readSavedApiConfig();
  return ["LOCAL_ONLY", "SIMULATE_OFFLINE"].includes(String(config.connectivityMode || config.cloudConnectionMode || "").trim().toUpperCase());
};

const simulatedOfflineStatus = async (apiUrl, stage = "sync") => {
  const localStatus = await repositories.status.get();
  lastStatus = {
    ...normalizeLocalStatus(localStatus),
    online: false,
    syncing: false,
    apiUrl: normalizeApiUrl(apiUrl),
    backendUrl: endpointUrl(apiUrl, "/api/health"),
    lastFailureKind: "APP_LOCAL_ONLY",
    lastHttpStatus: null,
    syncStage: stage,
    pullCompleted: false,
    lastError: "Local Only mode selected - cloud sync paused.",
  };
  return lastStatus;
};

const writeSyncLog = async (level, message, details = {}) => {
  const entry = `[FroozERP sync] ${message} ${JSON.stringify(details)}`;
  console.info(entry);
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("app_log", { level, message: entry });
  } catch {
    // Console logging remains available in browser/dev mode.
  }
};

const normalizeLocalStatus = (status = {}) => ({
  ...lastStatus,
  lastPushAt: status.lastPushAt || lastStatus.lastPushAt,
  lastPullAt: status.lastPullAt || lastStatus.lastPullAt,
  lastPushResult: status.lastPushResult || lastStatus.lastPushResult,
  lastSuccessfulSyncAt: status.lastSuccessfulSyncAt || lastStatus.lastSuccessfulSyncAt,
  currentCursor: status.currentCursor || lastStatus.currentCursor || "0",
  pendingOperations: Number(status.pendingOperations || 0),
  failedOperations: Number(status.failedOperations || 0),
  conflictOperations: Number(status.conflictOperations || 0),
  failedOperationDetails: Array.isArray(status.failedOperationDetails) ? status.failedOperationDetails : [],
  lastError: status.error || "",
  timeDiagnostics: getTimeDiagnostics(),
});

const logSyncEndpoint = (phase, apiUrl, path, extra = {}) => {
  writeSyncLog("INFO", "endpoint", {
    phase,
    apiUrl: normalizeApiUrl(apiUrl),
    endpoint: endpointUrl(apiUrl, path),
    ...extra,
  });
};

const syncContext = ({ user, deviceInfo, branchId }) => ({
  userId: user?.id,
  deviceId: deviceInfo?.device_id,
  deviceName: deviceInfo?.device_name,
  companyId: String(user?.company_id || deviceInfo?.company_id || ""),
  branchId: String(branchId || user?.branch_id || ""),
  operationalLocationId: String(
    user?.operational_location_id || deviceInfo?.operational_location_id || ""
  ),
  deviceSessionToken: user?.device_session_token || "",
});

export async function checkBackendHealth(apiUrl, options = {}) {
  const health = await checkFroozBackendHealth(apiUrl, options);
  return options.details ? health : health.online;
}

export async function initialiseSync({ apiUrl, user, deviceInfo, branchId }) {
  const localStatus = await repositories.status.get();
  lastStatus = normalizeLocalStatus(localStatus);
  if (cloudAccessDisabledByOwner()) {
    writeSyncLog("INFO", "sync-paused", { code: "APP_LOCAL_ONLY", apiUrl: normalizeApiUrl(apiUrl) });
    return simulatedOfflineStatus(apiUrl, "initialise");
  }
  const context = syncContext({ user, deviceInfo, branchId });
  if (!isTauriRuntime() || !context.userId || !context.deviceId) return lastStatus;
  const apiConfig = readSavedApiConfig();
  const requireCloudIdentity = ["HYBRID", "CLOUD_ONLY", "CLOUD_PRODUCTION", "FIELD_REMOTE_DEVICE"].includes(apiConfig.mode);
  const health = await checkBackendHealth(apiUrl, { details: true, reason: "sync-initialise", requireCloudIdentity });
  lastStatus = {
    ...lastStatus,
    online: Boolean(health.online),
    apiUrl: health.apiUrl || normalizeApiUrl(apiUrl),
    backendUrl: health.url || endpointUrl(apiUrl, "/api/health"),
    lastFailureKind: health.online ? "" : health.reasonCode,
    lastHttpStatus: health.httpStatus || null,
    lastError: health.online ? "" : health.message,
  };
  if (!health.online) return lastStatus;
  await checkRailwayServerTime(apiUrl).catch(() => markServerTimeOffline());
  lastStatus = { ...lastStatus, timeDiagnostics: getTimeDiagnostics() };
  logSyncEndpoint("register-device", apiUrl, "/api/sync/register-device", { deviceId: context.deviceId });
  const registrationResponse = await axios.post(endpointUrl(apiUrl, "/api/sync/register-device"), {
    device_id: context.deviceId,
    device_name: context.deviceName || "FroozERP Device",
    platform: currentDevicePlatform(),
    app_version: String(import.meta.env.VITE_APP_VERSION || "1.0.33"),
    branch_id: context.branchId,
    user_id: context.userId,
    role: user?.role_name || user?.role || "",
    app_mode: apiConfig.mode || "",
    company_id: apiConfig.companyId || "",
    sub_branch_id: apiConfig.subBranchId || "",
    cloud_api_url: apiConfig.cloudApiUrl || "",
    branch_lan_api_url: apiConfig.branchLanApiUrl || "",
    custom_api_url: apiConfig.customApiUrl || "",
  }, withTimeout());
  const identityResponse = await axios.get(endpointUrl(apiUrl, "/api/device/identity"), {
    ...withTimeout(),
    params: {
      user_id: context.userId,
      device_id: context.deviceId,
      branch_id: context.branchId,
    },
  });
  lastStatus = {
    ...lastStatus,
    canonicalIdentity: identityResponse.data || registrationResponse.data || null,
  };
  return lastStatus;
}

/**
 * Answered failures that are not a verdict on the purchase, so they must be retried rather than
 * recorded as a rejection. Authentication failures are handled separately by the same rule.
 */
const NON_BUSINESS_REPLAY_KINDS = new Set([
  SESSION_FAILURE_KINDS.PERMISSION_DENIED,
  SESSION_FAILURE_KINDS.IDENTITY_CONFLICT,
  SESSION_FAILURE_KINDS.SERVER_FAULT,
]);

const replayOfflinePurchase = async ({ apiUrl, operation, context }) => {
  const requestStartedAt = Date.now();
  try {
    const response = await axios.post(
      endpointUrl(apiUrl, "/api/v3/purchase-bills"),
      // Without the queuing user's identity fields: the server takes identity from the session, and
      // a stale `user_id` here was refused as a session substitution. See syncPushCycle.js.
      purchaseReplayBody(operation),
      {
        ...withTimeout(20000),
        headers: {
          // Optional form: this path previously passed the raw token through, so an absent token
          // sent no header at all rather than an empty one. Preserve that exactly.
          ...(optionalSessionAuthHeaders(context.deviceSessionToken) || {}),
          "x-idempotency-key": operation.operation_id,
        },
      },
    );
    const responseReceivedAt = Date.now();
    observeServerTime({
      serverTime: response.data?.server_time,
      requestStartedAt,
      responseReceivedAt,
    });
    return {
      acknowledgement: {
        operation_id: operation.operation_id,
        status: "accepted",
        server_entity_version: 1,
        server_updated_at: response.data?.server_time || authoritativeUtcNowIso(),
        error_code: null,
        message: response.data?.message || "Purchase acknowledged",
        result_payload: response.data || {},
      },
      serverTime: response.data?.server_time || "",
    };
  } catch (error) {
    if (!error?.response) throw error;
    // An acknowledgement is a verdict *on the purchase* — it marks the operation `failed` in
    // `sync_outbox` and the purchase `failed` in `local_purchases`, out of the automatic queue and
    // waiting on a manual retry. Only a server that actually judged the purchase may cause that.
    //
    // A refused session, a permission wall, or a broken server judged nothing: the purchase is
    // still perfectly good and will go through once the session, the role or the server is fixed.
    // Rethrowing hands these to the caller's `catch`, which releases the operations back to
    // pending so the next sync retries them.
    //
    // This mattered little while nothing returned 401. After A-4 puts `requireAuth` on every route,
    // an expired session would otherwise mark a shop's whole queue of offline purchases as business
    // failures — the shop's morning of sales, flagged as rejected because a token aged out.
    const classified = classifySessionFailure(error);
    if (classified.authentication || NON_BUSINESS_REPLAY_KINDS.has(classified.kind)) throw error;
    const status = Number(error.response.status || 0);
    const data = error.response.data || {};
    return {
      acknowledgement: {
        operation_id: operation.operation_id,
        status: status === 409 ? "conflict" : "rejected",
        server_entity_version: null,
        server_updated_at: data.server_time || authoritativeUtcNowIso(),
        error_code: data.code || `HTTP_${status || 500}`,
        message: data.message || "Offline purchase replay was rejected",
        result_payload: data,
      },
      serverTime: data.server_time || "",
    };
  }
};

export async function pushPendingOperations({ apiUrl, user, deviceInfo, branchId }) {
  const context = syncContext({ user, deviceInfo, branchId });
  if (cloudAccessDisabledByOwner()) {
    writeSyncLog("INFO", "push-blocked", { code: "APP_LOCAL_ONLY", apiUrl: normalizeApiUrl(apiUrl) });
    return simulatedOfflineStatus(apiUrl, "push");
  }
  // No outbox here (a browser, or no signed-in device yet), so this push definitely moved nothing.
  // A definite 0, not silence: silence means "not known" and would keep the screens refreshing
  // every minute for no reason (local/syncRefreshPolicy.js).
  if (!isTauriRuntime() || !context.userId || !context.deviceId) return { ...lastStatus, pushedChanges: 0 };
  const operations = await repositories.outbox.pending(50);
  if (operations.length === 0) {
    writeSyncLog("INFO", "push-skipped", {
      apiUrl: normalizeApiUrl(apiUrl),
      endpoint: endpointUrl(apiUrl, "/api/sync/push"),
      reason: "no-pending-operations",
    });
    return { ...normalizeLocalStatus(await repositories.status.get()), lastPushResult: "NO_PENDING_CHANGES", pushedChanges: 0 };
  }
  const operationIds = operations.map((operation) => operation.operation_id);
  await repositories.outbox.markSyncing(operationIds);
  logSyncEndpoint("push", apiUrl, "/api/sync/push", { count: operations.length });
  lastStatus = {
    ...lastStatus,
    syncStage: "push",
    syncProgressDone: 0,
    syncProgressTotal: operations.length,
  };
  // Acks are applied as each answer arrives and a failure releases only what is still unsettled;
  // see `runPushCycle` for why the order matters.
  const result = await runPushCycle({
    operations,
    now: authoritativeUtcNowIso,
    // One purchase the cloud will not take must not keep every queued bill on this device, so the
    // cycle carries on past a replay the cloud actually answered. While the cloud is unreachable
    // there is nothing to carry on to, and the same classifier that decides whether to pull says so.
    continueAfterReplayFailure: (error) => !error?.froozConnectivity && classifySyncError(error, apiUrl).online,
    pushRegular: async (regularOperations) => {
      const pushStartedAt = Date.now();
      const response = await axios.post(endpointUrl(apiUrl, "/api/sync/push"), {
        user_id: context.userId,
        device_id: context.deviceId,
        company_id: context.companyId,
        branch_id: context.branchId,
        operational_location_id: context.operationalLocationId,
        client_timestamp: authoritativeUtcNowIso(),
        operations: regularOperations.map((operation) => ({
          operation_id: operation.operation_id,
          idempotency_key: operation.operation_id,
          entity_type: operation.entity_type,
          entity_id: operation.entity_id,
          operation_type: operation.operation_type,
          version: operation.version,
          payload: operation.payload,
          created_at: operation.created_at,
        })),
      }, {
        ...withTimeout(15000),
        headers: optionalSessionAuthHeaders(context.deviceSessionToken),
      });
      const serverTime = response.data?.server_time || "";
      observeServerTime({
        serverTime,
        requestStartedAt: pushStartedAt,
        responseReceivedAt: Date.now(),
      });
      return { acknowledgements: response.data?.acknowledgements || [], serverTime };
    },
    replayPurchase: (operation) => replayOfflinePurchase({ apiUrl, operation, context }),
    applyAcks: (acknowledgements, serverTime) => repositories.outbox.applyAcks(
      acknowledgements,
      context.deviceId,
      serverTime,
    ),
    release: (ids, message) => repositories.outbox.release(ids, message),
  });
  writeSyncLog("INFO", "push-result", {
    apiUrl: normalizeApiUrl(apiUrl),
    endpoint: endpointUrl(apiUrl, "/api/sync/push"),
    status: 200,
    operationCount: operations.length,
    acknowledgementCount: result.acknowledgementCount,
    unacknowledgedCount: result.unacknowledged.length,
  });
  const status = result.status || await repositories.status.get();
  lastStatus = {
    ...normalizeLocalStatus(status),
    online: true,
    lastError: "",
    apiUrl: normalizeApiUrl(apiUrl),
    // Suppliers the cloud created because a queued purchase named one. Carried on the status so
    // the screen can say so once; local/offlineSupplier.js says why the owner has to hear it.
    createdSuppliers: suppliersCreatedByReplay(result.purchaseAcknowledgements),
    // How much this push actually settled, so the caller can tell a cycle that moved something
    // from one that moved nothing (local/syncRefreshPolicy.js). A number, never a guess: absent
    // means unknown, and unknown must never be read as zero.
    pushedChanges: Number(result.acknowledgementCount || 0),
    syncStage: "push",
    syncProgressDone: operations.length,
    syncProgressTotal: operations.length,
  };
  return lastStatus;
}

export async function pullServerChanges({ apiUrl, user, deviceInfo, branchId }) {
  if (cloudAccessDisabledByOwner()) {
    writeSyncLog("INFO", "pull-blocked", { code: "APP_LOCAL_ONLY", apiUrl: normalizeApiUrl(apiUrl) });
    return simulatedOfflineStatus(apiUrl, "pull");
  }
  const context = syncContext({ user, deviceInfo, branchId });
  if (!isTauriRuntime() || !context.userId || !context.deviceId) return lastStatus;
  const localStatus = await repositories.status.get();
  const cursor = localStatus.currentCursor || "0";
  logSyncEndpoint("pull", apiUrl, "/api/sync/pull", { cursor });
  const pullStartedAt = Date.now();
  const response = await axios.get(endpointUrl(apiUrl, "/api/sync/pull"), {
    ...withTimeout(15000),
    headers: optionalSessionAuthHeaders(context.deviceSessionToken),
    params: {
      user_id: context.userId,
      device_id: context.deviceId,
      company_id: context.companyId,
      branch_id: context.branchId,
      operational_location_id: context.operationalLocationId,
      cursor,
      limit: 50,
      // Not `cursor === "0"`. A bootstrap that delivered nothing still stores the watermark, so
      // testing the cursor alone made an empty device unable to ever ask again. See
      // referenceBootstrapDecision.js.
      bootstrap_protocol: bootstrapProtocolFor({
        cursor,
        referenceRows: localStatus.referenceRows,
      }),
    },
  });
  const pullReceivedAt = Date.now();
  observeServerTime({
    serverTime: response.data?.server_time,
    requestStartedAt: pullStartedAt,
    responseReceivedAt: pullReceivedAt,
  });
  writeSyncLog("INFO", "pull-result", {
    apiUrl: normalizeApiUrl(apiUrl),
    endpoint: endpointUrl(apiUrl, "/api/sync/pull"),
    status: response.status,
    changeCount: (response.data?.changes || []).length,
    bootstrapRecordCount: (response.data?.reference_bootstrap?.records || []).length,
    nextCursor: response.data?.next_cursor || cursor,
    hasMore: Boolean(response.data?.has_more),
  });
  const status = response.data?.reference_bootstrap
    ? await repositories.pull.bootstrap({
        bootstrap: response.data.reference_bootstrap,
        deviceId: context.deviceId,
        serverTime: response.data?.server_time,
      })
    : await applyPulledChanges({
        changes: response.data?.changes || [],
        nextCursor: response.data?.next_cursor || cursor,
        deviceId: context.deviceId,
        serverTime: response.data?.server_time,
      });
  lastStatus = {
    ...normalizeLocalStatus(status),
    online: true,
    lastError: "",
    apiUrl: normalizeApiUrl(apiUrl),
    syncStage: "pull",
    // What this pull brought down, counted from the answer itself rather than inferred.
    pulledChanges: (response.data?.changes || []).length,
    bootstrapRecords: (response.data?.reference_bootstrap?.records || []).length,
  };
  return { ...lastStatus, hasMore: Boolean(response.data?.has_more) };
}

export async function applyPulledChanges({ changes, nextCursor, deviceId, serverTime }) {
  return repositories.pull.apply({ changes, nextCursor, deviceId, serverTime });
}

export async function retryFailedOperations() {
  const status = await repositories.outbox.retryFailed();
  lastStatus = normalizeLocalStatus(status);
  return lastStatus;
}

export async function getSyncStatus() {
  if (!isTauriRuntime()) return lastStatus;
  const status = await repositories.status.get();
  lastStatus = normalizeLocalStatus(status);
  return lastStatus;
}

export async function syncNow({ apiUrl, user, deviceInfo, branchId, force = false }) {
  if (cloudAccessDisabledByOwner()) {
    writeSyncLog("INFO", "sync-blocked", { code: "APP_LOCAL_ONLY", apiUrl: normalizeApiUrl(apiUrl) });
    return simulatedOfflineStatus(apiUrl, "sync");
  }
  return syncFlight.run(async () => {
    // Checked again when the cycle actually starts: a forced follow-up can start after Local Only
    // was switched on while it waited, and then it must not reach the cloud.
    if (cloudAccessDisabledByOwner()) {
      writeSyncLog("INFO", "sync-blocked", { code: "APP_LOCAL_ONLY", apiUrl: normalizeApiUrl(apiUrl) });
      return simulatedOfflineStatus(apiUrl, "sync");
    }
    // Reset to "not known" (null), never 0: these three decide whether the screens redraw, and a
    // leftover count from the previous cycle -- or a zero standing in for a phase that never ran --
    // would be read as fact. Null means refresh, which is what this did before any of them existed.
    lastStatus = {
      ...lastStatus,
      syncing: true,
      lastError: "",
      apiUrl: normalizeApiUrl(apiUrl),
      syncStage: "starting",
      pullCompleted: false,
      pulledChanges: null,
      bootstrapRecords: null,
      pushedChanges: null,
    };
    // True once this cycle's pull loop finished, even if the push failed: the caller refreshes POS
    // and business data on it, because new lots arrived either way.
    let pullCompleted = false;
    try {
      await initialiseSync({ apiUrl, user, deviceInfo, branchId });
      if (!lastStatus.online) {
        const offlineError = new Error(lastStatus.lastError || getConnectivitySnapshot().message || "Offline - backend unreachable");
        offlineError.froozConnectivity = true;
        throw offlineError;
      }
      // A push that failed while the cloud is reachable (one stuck purchase replay, a 403) must not
      // stop the pull -- that is what kept a saved Stock Arrival from ever reaching POS.
      const { pushStatus, pushError, pullStatus } = await runPushThenPull({
        push: () => pushPendingOperations({ apiUrl, user, deviceInfo, branchId }),
        pullOnce: () => pullServerChanges({ apiUrl, user, deviceInfo, branchId }),
        pullAfterPushFailure: (error) => !error?.froozConnectivity && classifySyncError(error, apiUrl).online,
      });
      pullCompleted = true;
      if (pushError) {
        lastStatus = { ...lastStatus, syncStage: "push" };
        throw pushError;
      }
      const completed = await repositories.cycle.complete(
        syncContext({ user, deviceInfo, branchId }).deviceId,
        pullStatus.timeDiagnostics?.railwayServerUtcTime || pullStatus.lastPullAt,
        pushStatus.lastPushResult || "ACKNOWLEDGED",
      );
      lastStatus = { ...lastStatus, ...normalizeLocalStatus(completed) };
      // Taken from the two phases' own answers, not from whatever they happened to leave on
      // `lastStatus`: the no-pending-operations branch of the push returns its status without
      // assigning it, which is the ordinary case -- nothing queued, nothing new -- and that is
      // exactly the cycle the refresh is meant to skip (local/syncRefreshPolicy.js).
      lastStatus = {
        ...lastStatus,
        pushedChanges: Number.isFinite(Number(pushStatus?.pushedChanges)) ? Number(pushStatus.pushedChanges) : null,
        pulledChanges: Number.isFinite(Number(pullStatus?.pulledChanges)) ? Number(pullStatus.pulledChanges) : null,
        bootstrapRecords: Number.isFinite(Number(pullStatus?.bootstrapRecords)) ? Number(pullStatus.bootstrapRecords) : null,
      };
      resetBackoff();
      lastStatus = { ...lastStatus, syncing: false, online: true, lastError: "", syncStage: "idle", syncProgressDone: 0, syncProgressTotal: 0, pullCompleted };
      return lastStatus;
    } catch (error) {
      clampBackoff();
      const classified = classifySyncError(error, apiUrl);
      const message = classified.message;
      writeSyncLog(classified.online ? "WARN" : "ERROR", "sync-failed", {
        apiUrl: normalizeApiUrl(apiUrl),
        backendUrl: endpointUrl(apiUrl, "/api/health"),
        stage: lastStatus.syncStage || "unknown",
        kind: classified.kind,
        status: classified.status || null,
        message,
      });
      const status = await repositories.status.fail(message);
      lastStatus = {
        ...normalizeLocalStatus(status),
        syncing: false,
        online: classified.online,
        lastError: message,
        lastFailureKind: classified.kind,
        lastHttpStatus: classified.status,
        apiUrl: normalizeApiUrl(apiUrl),
        backendUrl: endpointUrl(apiUrl, "/api/health"),
        syncStage: "failed",
        pullCompleted,
      };
      return lastStatus;
    }
  }, { force: force === true });
}

export async function initialPullForApprovedDevice({ apiUrl, user, deviceInfo, branchId }) {
  if (cloudAccessDisabledByOwner()) {
    throw new Error("Initial device provisioning requires FroozERP cloud access.");
  }
  await initialiseSync({ apiUrl, user, deviceInfo, branchId });
  if (!lastStatus.online || !lastStatus.canonicalIdentity) {
    throw new Error(lastStatus.lastError || "The approved cloud device identity could not be confirmed.");
  }
  let pullStatus = await pullServerChanges({ apiUrl, user, deviceInfo, branchId });
  while (pullStatus.hasMore) {
    pullStatus = await pullServerChanges({ apiUrl, user, deviceInfo, branchId });
  }
  const completed = await repositories.cycle.complete(
    syncContext({ user, deviceInfo, branchId }).deviceId,
    pullStatus.timeDiagnostics?.railwayServerUtcTime || pullStatus.lastPullAt,
    "INITIAL_PULL_ACKNOWLEDGED",
  );
  lastStatus = {
    ...lastStatus,
    ...normalizeLocalStatus(completed),
    canonicalIdentity: lastStatus.canonicalIdentity,
    syncing: false,
    online: true,
    lastError: "",
    syncStage: "idle",
  };
  return lastStatus;
}

export function getNextRetryDelay() {
  return backoffMs;
}

export async function queueSafeSyncTest({ value, user, deviceInfo, branchId }) {
  const entityId = `phase2-test-${Date.now()}`;
  await repositories.syncTest.queue({
    entityId,
    value,
    branchId: String(branchId || user?.branch_id || ""),
    deviceId: deviceInfo?.device_id,
    userId: user?.id ? String(user.id) : "",
  });
  return entityId;
}
