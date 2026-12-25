importScripts("assets/public-suffix-data.js", "site-scope.js");

function t(key, substitutions) {
  return chrome.i18n?.getMessage?.(key, substitutions) || key;
}

function reportAsyncError(error) {
  const message = error?.message || String(error || "");
  // Network events can finish after their tab has been closed. Chrome reports
  // that normal race as an extension error if it reaches console.error, which
  // makes unpacked updates look broken even though no state was lost.
  if (/No tab with id/i.test(message)) return;
  console.error(error);
}

const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 12,
  enabled: true,
  learnedDomains: [],
  autoSiteScope: false,
  ignoredDomains: [],
  proxyHost: "127.0.0.1",
  proxyPort: 1080,
  proxyMode: "unset",
  proxyType: "socks5",
  lastDetectedDomain: null,
  lastDetectedAt: null,
  lastProxyError: null,
  lastIssueType: null,
  lastIssueDomain: null,
  lastIssueError: null,
  lastIssueAt: null,
  lastGlobalCheck: null,
  lastNotificationStatus: null,
  lastNotificationDomain: null,
  lastNotificationAt: null,
  lastNotificationError: null,
  proxySetupReminderAt: null,
  proxySetupFailureReminderAt: null,
  proxySetupReminderCount: 0,
  debugEnabled: false,
  debugLog: []
});

// The debug log is large and is written by its own batching queue. Keeping it
// out of the settings read/write path stops a settings save from resurrecting
// or dropping entries that queue wrote concurrently.
const PERSISTED_DEFAULTS = Object.freeze(Object.fromEntries(
  Object.entries(DEFAULT_SETTINGS).filter(([key]) => key !== "debugLog")
));

const RETRYABLE_ERRORS = Object.freeze([
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_TIMED_OUT",
  "ERR_EMPTY_RESPONSE",
  "ERR_SSL_PROTOCOL_ERROR",
  "ERR_QUIC_PROTOCOL_ERROR",
  "ERR_HTTP2_PROTOCOL_ERROR",
  "ERR_CERT_AUTHORITY_INVALID",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_NAME_RESOLUTION_FAILED",
  "ERR_DNS_TIMED_OUT",
  "ERR_DNS_SERVER_FAILED",
  "ERR_DNS_MALFORMED_RESPONSE",
  "ERR_FAILED"
]);

const GATEWAY_CONNECTION_ERRORS = Object.freeze([
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_SOCKS_CONNECTION_FAILED"
]);
const PROXY_SETUP_NOTIFICATION_ID = "proxy-setup-required";
const PROXY_SETUP_REMINDER_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const DNS_RESOLUTION_ERRORS = new Set([
  "ERR_NAME_NOT_RESOLVED",
  "ERR_NAME_RESOLUTION_FAILED",
  "ERR_DNS_TIMED_OUT",
  "ERR_DNS_SERVER_FAILED",
  "ERR_DNS_MALFORMED_RESPONSE"
]);

const RETRYABLE_TYPES = new Set([
  "main_frame",
  "sub_frame",
  "script",
  "stylesheet",
  "media",
  "image",
  "xmlhttprequest",
  "websocket",
  "other"
]);

// A map whose contents outlive the service worker. Mutating it schedules a
// write to chrome.storage.session; restoreSessionState reads it back into the
// same object after a restart. Only the maps whose entries carry a deadline
// use this -- see the note on SESSION_STATE_KEY below.
class SessionMap extends Map {
  set(key, value) {
    const result = super.set(key, value);
    scheduleSessionFlush();
    return result;
  }
  delete(key) {
    const removed = super.delete(key);
    if (removed) scheduleSessionFlush();
    return removed;
  }
  clear() {
    if (this.size > 0) scheduleSessionFlush();
    super.clear();
  }
}

const retryCooldowns = new SessionMap();
const tabIssues = new SessionMap();
const tabRequestIssues = new SessionMap();
const requestRouteObservations = new Map();
const tabNavigationEpochs = new Map();
const requestSuccesses = new Map();
let requestSequence = 0;
const tabMainHosts = new SessionMap();
const tabConnectionResults = new SessionMap();
const tabRoutedHosts = new SessionMap();
const detectionCandidates = new SessionMap();
const reloadTimers = new Map();
const gatewayRetryStates = new Map();
const directRecoveryTrials = new SessionMap();
const directRecoveryCooldowns = new SessionMap();
const tabRecoveryStates = new SessionMap();
const clientFilterCandidates = new Map();
const tabClientFilterHosts = new SessionMap();
const iframeRetryTimers = new Map();
const slowLoadWatchdogs = new Map();
const pendingLearnedNotifications = new Set();
let learnedNotificationTimer = null;
const learningQueues = new Map();
const directProbeInFlight = new Map();
const directProbeCache = new Map();
const probeWaiters = [];
let activeProbeCount = 0;

const AUTO_LEARN_ERROR_THRESHOLDS = Object.freeze({
  ERR_CONNECTION_RESET: { main: 2, embedded: 1 },
  ERR_CONNECTION_CLOSED: { main: 2, embedded: 1 },
  ERR_CONNECTION_TIMED_OUT: { main: 1, embedded: 1 },
  ERR_TIMED_OUT: { main: 1, embedded: 1 },
  ERR_EMPTY_RESPONSE: { main: 3, embedded: 2 },
  // A handshake that fails at the TLS layer is one of the signatures this
  // extension exists for. It asked for two main-frame failures at first, as a
  // guard against a genuinely misconfigured server or an outdated cipher, but
  // that guard did not work: this error happens exactly once per navigation,
  // and a candidate expires after CANDIDATE_WINDOW_MS, so reaching two meant
  // reloading the same blocked page inside thirty seconds. A person who tried
  // again later never got there, and nothing in the popup said to hurry.
  //
  // One main-frame failure is enough now. The direct probe still has to fail
  // first, and a route learned here is provisional: if it never loads through
  // the gateway it is removed after a day, so a misconfigured server costs a
  // stale entry for a day rather than a target that can never be reached.
  // An embedded failure still asks for two -- a page makes several requests to
  // the same host, so the count climbs there on its own.
  ERR_SSL_PROTOCOL_ERROR: { main: 1, embedded: 2 },
  // Protocol failures can also be a transient server or network event. Two
  // observations are required. Repeated top-level failures can outweigh a
  // successful origin probe; embedded failures still require a failed probe.
  ERR_QUIC_PROTOCOL_ERROR: { main: 2, embedded: 2 },
  ERR_HTTP2_PROTOCOL_ERROR: { main: 2, embedded: 2 },
  // This can indicate a genuinely invalid certificate, so it never bypasses
  // certificate validation. Repeated failures only allow the already-existing
  // selective route to retry resolution through the authenticated gateway.
  ERR_CERT_AUTHORITY_INVALID: { main: 2, embedded: 2 },
  ERR_NAME_NOT_RESOLVED: { main: 1, embedded: 1 },
  ERR_NAME_RESOLUTION_FAILED: { main: 1, embedded: 1 },
  ERR_DNS_TIMED_OUT: { main: 1, embedded: 1 },
  ERR_DNS_SERVER_FAILED: { main: 1, embedded: 1 },
  ERR_DNS_MALFORMED_RESPONSE: { main: 1, embedded: 1 },
  ERR_FAILED: { main: Number.MAX_SAFE_INTEGER, embedded: 2 }
});
const NON_ACTIONABLE_REQUEST_ERRORS = new Set([
  "net::ERR_ABORTED",
  "net::ERR_BLOCKED_BY_CLIENT",
  "net::ERR_BLOCKED_BY_ORB",
  "net::ERR_CACHE_MISS"
]);
const CRITICAL_CLIENT_FILTER_TYPES = new Set([
  "script",
  "shared_worker",
  "stylesheet",
  "websocket",
  "worker"
]);
const CLIENT_FILTER_CANDIDATE_WINDOW_MS = 10_000;
const SLOW_PAGE_THRESHOLD_MS = 12_000;
const SLOW_PAGE_ISSUE_HOLD_MS = 5 * 60_000;
const SLOW_WAIT_NOTIFICATION_PREFIX = "slow-wait:";
const CANDIDATE_WINDOW_MS = 30_000;
const DEBUG_LOG_LIMIT = 150;
const DEBUG_FLUSH_DELAY_MS = 150;
const DEBUG_BATCH_SIZE = 20;
const MAX_CONCURRENT_PROBES = 3;
const DIRECT_PROBE_CACHE_MS = 2_000;
const DIRECT_PROBE_TIMEOUT_MS = 2_500;
const DNS_DIRECT_PROBE_TIMEOUT_MS = 1_500;
const SAME_ORIGIN_ONLY_TYPES = new Set(["script", "stylesheet"]);
const RECOVERY_WINDOW_MS = 90_000;
const RECOVERY_SETTLE_DELAY_MS = 500;
const MAX_SETTLED_RECOVERY_RELOADS = 3;
const GATEWAY_RETRY_DELAYS_MS = Object.freeze([500, 1_500]);
const GATEWAY_HEALTH_TIMEOUT_MS = 750;
const GLOBAL_CHECK_REQUEST_TIMEOUT_MS = 10_000;
const GLOBAL_CHECK_TOTAL_TIMEOUT_MS = 25_000;
const GLOBAL_CHECK_POLL_DELAY_MS = 600;
const GLOBAL_OUTAGE_HOLD_MS = 15 * 60_000;
const DIRECT_RECOVERY_COOLDOWN_MS = 10 * 60_000;
const AUTO_ROUTE_RECOVERY_GRACE_MS = 60_000;
const MAIN_ROUTE_RELOAD_DELAY_MS = 0;
const MAIN_DIRECT_PROBE_TIMEOUT_MS = 1_000;
const MAIN_PROXY_PROBE_TIMEOUT_MS = 2_500;
const MAIN_PROXY_PROBE_LEASE_MS = 4_000;
const AUTO_DIRECT_RECHECK_INTERVAL_MS = 15 * 60_000;
const FAILED_ROUTE_DIRECT_CHECK_INTERVAL_MS = 4_000;
const FAILED_ROUTE_DIRECT_RETRY_MS = 6_000;
const AUTO_DIRECT_RECHECK_TIMEOUT_MS = 800;
const AUTO_DIRECT_RECHECK_LEASE_MS = 3_000;
const automaticDirectChecks = new Map();
const mainProxyChecks = new Map();
const automaticRecheckCandidates = new Map();
const failedRouteRetryTimers = new Map();
const observedSocketFamilies = new Set();
let automaticDirectCheckBusy = false;
let userSettingsRevision = 0;
const AUTO_ROUTE_ORIGINS_KEY = "autoRouteOrigins";
let debugEnabledCache = null;
let debugBuffer = [];
let debugFlushTimer = null;
let debugWriteQueue = Promise.resolve();
let settingsMutationQueue = Promise.resolve();
let routingSnapshot = { enabled: false, learnedDomains: [], ignoredDomains: [] };
let routingSnapshotReady = null;

// Chrome tears the service worker down after roughly thirty seconds without an
// event, which is shorter than several of the windows these maps implement: a
// detection candidate stays valid for thirty seconds, a reload cooldown for
// sixty, a recovery window for ninety. Held only in memory they were gone
// before the user came back to the tab, so a target that had already failed
// once started counting from zero and never reached its threshold.
//
// chrome.storage.session is the right home for them: it lives as long as the
// browser, is never written to disk, and is dropped at shutdown, which is the
// same lifetime these windows already assume. Every entry is timestamped, so
// nothing here needs a timer to survive -- the deadline is re-read on use.
const SESSION_STATE_KEY = "runtimeState";
const SESSION_FLUSH_DELAY_MS = 250;
const SESSION_MAPS = Object.freeze({
  retryCooldowns,
  tabIssues,
  tabRequestIssues,
  tabMainHosts,
  tabConnectionResults,
  tabRoutedHosts,
  detectionCandidates,
  tabRecoveryStates,
  tabClientFilterHosts,
  directRecoveryTrials,
  directRecoveryCooldowns
});
// tabRoutedHosts holds a Set per tab; the rest hold plain values.
const SESSION_SET_MAPS = new Set(["tabRoutedHosts"]);
// The tab-keyed maps are cleaned by tabs.onRemoved, which wakes the worker, so
// they cannot accumulate. These three are bounded by a deadline instead, and a
// deadline that passed while the worker was down would otherwise be restored
// and carried around until something happened to touch that exact key.
const SESSION_TTL_MS = Object.freeze({
  detectionCandidates: CANDIDATE_WINDOW_MS,
  retryCooldowns: 60_000,
  directRecoveryCooldowns: DIRECT_RECOVERY_COOLDOWN_MS
});

function sessionEntryExpired(name, value, now) {
  if (name === "tabIssues" && value === "client_filter_blocked") return true;
  if (name === "tabRecoveryStates") {
    return !Number.isFinite(value?.expiresAt) || now > value.expiresAt;
  }
  if (name === "directRecoveryTrials") return false;
  const ttl = SESSION_TTL_MS[name];
  if (!ttl) return false;
  const at = name === "retryCooldowns" ? value : (value?.lastAt ?? value?.at);
  return !Number.isFinite(at) || now - at > ttl;
}
let sessionFlushTimer = null;
let sessionWriteQueue = Promise.resolve();
let restoringSession = false;

function sessionArea() {
  return chrome.storage?.session || null;
}

function scheduleSessionFlush() {
  // The constructors below run before this file finishes evaluating, and a
  // restore writes through the same setters it is filling.
  if (restoringSession || !sessionArea() || sessionFlushTimer) return;
  sessionFlushTimer = setTimeout(() => {
    sessionFlushTimer = null;
    flushSessionState().catch((error) =>
      console.debug("Otomatik Erişim oturum durumu yazılamadı", error));
  }, SESSION_FLUSH_DELAY_MS);
}

function flushSessionState() {
  const area = sessionArea();
  if (!area) return Promise.resolve();
  const snapshot = Object.fromEntries(Object.entries(SESSION_MAPS).map(([name, map]) => [
    name,
    SESSION_SET_MAPS.has(name)
      ? [...map].map(([key, value]) => [key, [...value]])
      : [...map]
  ]));
  sessionWriteQueue = sessionWriteQueue
    .catch(() => {})
    .then(() => area.set({ [SESSION_STATE_KEY]: snapshot }));
  return sessionWriteQueue;
}

async function restoreSessionState() {
  const area = sessionArea();
  if (!area) return;
  const stored = await area.get({ [SESSION_STATE_KEY]: null });
  const snapshot = stored?.[SESSION_STATE_KEY];
  if (!snapshot || typeof snapshot !== "object") return;

  restoringSession = true;
  const now = Date.now();
  let dropped = 0;
  try {
    for (const [name, map] of Object.entries(SESSION_MAPS)) {
      const entries = Array.isArray(snapshot[name]) ? snapshot[name] : [];
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, value] = entry;
        // An event that arrived before the restore finished carries fresher
        // truth than the snapshot, so a key already present is left alone.
        if (map.has(key)) continue;
        if (sessionEntryExpired(name, value, now)) {
          dropped += 1;
          continue;
        }
        map.set(key, SESSION_SET_MAPS.has(name) ? new Set(value) : value);
      }
    }
  } finally {
    restoringSession = false;
  }
  // Writing back collapses whatever the prune removed, so the stored blob
  // cannot grow across a run of restarts.
  if (dropped > 0) await flushSessionState();
}

const sessionReady = restoreSessionState().catch((error) => {
  console.debug("Otomatik Erişim oturum durumu okunamadı", error);
});

function queueSettingsMutation(task) {
  const current = settingsMutationQueue
    .catch(() => {})
    .then(task);
  settingsMutationQueue = current.catch(() => {});
  return current;
}

async function flushDebugBuffer() {
  if (debugFlushTimer) {
    clearTimeout(debugFlushTimer);
    debugFlushTimer = null;
  }
  if (debugBuffer.length === 0) return debugWriteQueue;
  const batch = debugBuffer.splice(0, debugBuffer.length);
  debugWriteQueue = debugWriteQueue.then(async () => {
    const { debugEnabled = false, debugLog = [] } = await chrome.storage.local.get({
      debugEnabled: false,
      debugLog: []
    });
    debugEnabledCache = Boolean(debugEnabled);
    if (!debugEnabledCache) return;
    await chrome.storage.local.set({
      debugLog: [...(Array.isArray(debugLog) ? debugLog : []), ...batch].slice(-DEBUG_LOG_LIMIT)
    });
  });
  return debugWriteQueue;
}

function appendDebug(event, data = {}) {
  const enqueue = async () => {
    if (debugEnabledCache === null) {
      const state = await chrome.storage.local.get({ debugEnabled: false });
      debugEnabledCache = Boolean(state.debugEnabled);
    }
    if (!debugEnabledCache) return;
    debugBuffer.push({ at: new Date().toISOString(), event, ...data });
    if (debugBuffer.length >= DEBUG_BATCH_SIZE) return flushDebugBuffer();
    if (!debugFlushTimer) {
      debugFlushTimer = setTimeout(() => {
        flushDebugBuffer().catch((error) =>
          console.debug("Otomatik Erişim debug kaydı yazılamadı", error));
      }, DEBUG_FLUSH_DELAY_MS);
    }
  };
  return enqueue().catch((error) =>
    console.debug("Otomatik Erişim debug kaydı hazırlanamadı", error));
}

function actionTarget(tabId, values) {
  return Number.isInteger(tabId) && tabId >= 0 ? { ...values, tabId } : values;
}

function normalizeDomain(value) {
  const candidate = String(value ?? "").trim().toLowerCase();
  if (!candidate) return null;

  try {
    const withScheme = candidate.includes("://") ? candidate : `https://${candidate}`;
    const hostname = new URL(withScheme).hostname.replace(/^\.+|\.+$/g, "");
    if (!hostname || hostname === "localhost" || hostname.includes(" ") || hostname.includes("*")) return null;
    return hostname;
  } catch {
    return null;
  }
}

function normalizeDomains(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(normalizeDomain)
    .filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function normalizeRoutes(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(value => SiteScope.normalize(value, normalizeDomain)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function isCovered(host, domains) {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isLearned(host, domains) {
  return Boolean(host && domains.some(rule => SiteScope.matches(host, rule)));
}

function isRouted(host, settings) {
  return isLearned(host, settings.learnedDomains) && !isCovered(host, settings.ignoredDomains);
}

function hasSiteScope(host, domains) {
  return domains.some(rule => rule.startsWith("*.") && SiteScope.matches(host, rule));
}

function mainHostAliases(host, requestType = "main_frame") {
  if (requestType !== "main_frame") return [host];
  return host.startsWith("www.")
    ? [host, host.slice(4)]
    : [host, `www.${host}`];
}

function isLocalHost(host) {
  const candidate = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!candidate) return true;
  if (candidate === "localhost" || candidate.endsWith(".localhost") || candidate.endsWith(".local")) {
    return true;
  }
  if (candidate === "::" || candidate === "::1") return true;
  if (candidate.includes(":")) {
    return candidate.startsWith("fc") || candidate.startsWith("fd") ||
      candidate.startsWith("fe8") || candidate.startsWith("fe9") ||
      candidate.startsWith("fea") || candidate.startsWith("feb");
  }
  const parts = candidate.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  return parts[0] === 0 ||
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168);
}

async function getSettings() {
  const saved = await chrome.storage.local.get(PERSISTED_DEFAULTS);
  const proxyMode = normalizeProxyMode(saved.proxyMode);
  const ignoredDomains = normalizeDomains(saved.ignoredDomains);
  const learnedDomains = normalizeRoutes(saved.learnedDomains)
    .filter((domain) => !isCovered(SiteScope.base(domain), ignoredDomains));
  const settings = {
    ...PERSISTED_DEFAULTS,
    ...saved,
    schemaVersion: DEFAULT_SETTINGS.schemaVersion,
    enabled: Boolean(saved.enabled),
    debugEnabled: Boolean(saved.debugEnabled),
    learnedDomains,
    autoSiteScope: Boolean(saved.autoSiteScope),
    ignoredDomains,
    proxyMode,
    proxyType: proxyMode === "custom" ? normalizeProxyType(saved.proxyType) : DEFAULT_SETTINGS.proxyType,
    proxyHost: proxyMode === "custom"
      ? normalizeProxyHost(saved.proxyHost) || DEFAULT_SETTINGS.proxyHost
      : DEFAULT_SETTINGS.proxyHost,
    proxyPort: proxyMode === "custom"
      ? normalizeProxyPort(saved.proxyPort) || DEFAULT_SETTINGS.proxyPort
      : DEFAULT_SETTINGS.proxyPort
  };
  routingSnapshot = {
    enabled: settings.enabled,
    learnedDomains: settings.learnedDomains,
    ignoredDomains: settings.ignoredDomains
  };
  return settings;
}

const PROXY_DIRECTIVES = Object.freeze({
  socks5: "SOCKS5",
  socks4: "SOCKS",
  http: "PROXY",
  https: "HTTPS"
});

function normalizeProxyType(value) {
  const type = String(value || "").trim().toLowerCase();
  return Object.hasOwn(PROXY_DIRECTIVES, type) ? type : DEFAULT_SETTINGS.proxyType;
}

function normalizeProxyMode(value) {
  return ["local", "custom"].includes(value) ? value : "unset";
}

function hasConfiguredProxy(settings) {
  return ["local", "custom"].includes(settings.proxyMode);
}

function normalizeProxyHost(value) {
  const host = String(value || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host.length > 253 || /[\s/\\?#@]/.test(host)) return null;
  if (host.includes(":")) return /^[0-9a-f:.]+$/i.test(host) ? host : null;
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
    ? host
    : null;
}

function normalizeProxyPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

routingSnapshotReady = getSettings().catch((error) => {
  console.debug("Otomatik Erişim ayarları hazırlanamadı", error);
});

function buildPacScript(settings, origins, proxyChecks = []) {
  const directChecks = JSON.stringify(Object.fromEntries([...automaticDirectChecks]
    .filter(([, check]) => check.revision === userSettingsRevision && check.expiresAt > Date.now())
    .map(([host, check]) => [host, check.expiresAt])));
  const learnedDomains = JSON.stringify(settings.learnedDomains);
  const automaticRoutes = JSON.stringify(settings.learnedDomains.filter(host => Object.hasOwn(origins, routeFamily(host))));
  const siteBoundaries = JSON.stringify(Object.fromEntries(settings.learnedDomains.filter(rule => rule.startsWith("*."))
    .map(rule => [rule, SiteScope.delegatedZones(SiteScope.base(rule))])));
  const fallbackDomains = JSON.stringify(settings.learnedDomains.filter(host => {
    const family = routeFamily(host);
    const origin = origins[family];
    return origin?.requestType === "main_frame" && Number.isFinite(origin.learnedAt) &&
      origin.learnedAt > 0 && !origin.usesWebSocket && !observedSocketFamilies.has(family);
  }));
  const ignoredDomains = JSON.stringify(settings.ignoredDomains);
  const directive = PROXY_DIRECTIVES[settings.proxyType] || PROXY_DIRECTIVES.socks5;
  const proxyHost = settings.proxyHost.includes(":") ? `[${settings.proxyHost}]` : settings.proxyHost;
  const proxy = `${directive} ${proxyHost}:${settings.proxyPort}`;

  return `
function FindProxyForURL(url, host) {
  host = host.toLowerCase().replace(/\\.$/, "");
  var learnedDomains = ${learnedDomains};
  var automaticRoutes = ${automaticRoutes};
  var siteBoundaries = ${siteBoundaries};
  var fallbackDomains = ${fallbackDomains};
  var ignoredDomains = ${ignoredDomains};
  var directChecks = ${directChecks};
  var proxyChecks = ${JSON.stringify(Object.fromEntries(proxyChecks))};
  var address = host.replace(/^\\[|\\]$/g, "");
  var ipv4 = address.split(".");
  var isPrivateIpv4 = false;
  // Every label has to be a real octet, exactly as isLocalHost checks it.
  // Reading only the first two would classify a host name such as
  // "10.media.example.com" as a private address and force it DIRECT, so a
  // learned route for that host would never reach the gateway.
  if (ipv4.length === 4) {
    var isDottedQuad = true;
    for (var octetIndex = 0; octetIndex < 4; octetIndex++) {
      if (!/^\\d{1,3}$/.test(ipv4[octetIndex]) || parseInt(ipv4[octetIndex], 10) > 255) {
        isDottedQuad = false;
        break;
      }
    }
    if (isDottedQuad) {
      var first = parseInt(ipv4[0], 10);
      var second = parseInt(ipv4[1], 10);
      isPrivateIpv4 = first === 0 || first === 10 || first === 127 ||
        (first === 169 && second === 254) ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168);
    }
  }
  var isPrivateIpv6 = address.indexOf(":") !== -1 &&
    (address === "::" || address === "::1" ||
     shExpMatch(address, "fc*") || shExpMatch(address, "fd*") ||
     shExpMatch(address, "fe8*") || shExpMatch(address, "fe9*") ||
     shExpMatch(address, "fea*") || shExpMatch(address, "feb*"));

  if (isPlainHostName(host) ||
      host === "localhost" ||
      dnsDomainIs(host, ".localhost") ||
      dnsDomainIs(host, ".local") ||
      isPrivateIpv4 ||
      isPrivateIpv6) {
    return "DIRECT";
  }

  for (var ignoredIndex = 0; ignoredIndex < ignoredDomains.length; ignoredIndex++) {
    var ignored = ignoredDomains[ignoredIndex];
    if (host === ignored || dnsDomainIs(host, "." + ignored)) {
      return "DIRECT";
    }
  }

  // Embedded expiry restores normal proxy selection even if the worker ends
  // during a check. Only the exact checked hostname can temporarily go direct.
  if (directChecks[host] && Date.now() < directChecks[host]) return "DIRECT";
  // An unverified route is scoped to this origin and expires even if the
  // service worker is stopped before it can remove the PAC entry.
  var proxyCheck = Object.prototype.hasOwnProperty.call(proxyChecks, host) ? proxyChecks[host] : null;
  if (proxyCheck && Date.now() < proxyCheck.expiresAt && url.indexOf(proxyCheck.origin + "/") === 0) return "${proxy}";
  var selected = learnedDomains.indexOf(host) !== -1 ? host : null;
  for (var j = 0; j < learnedDomains.length; j++) {
    var rule = learnedDomains[j];
    if (rule.indexOf("*.") !== 0) continue;
    var base = rule.slice(2);
    if ((host === base || dnsDomainIs(host, "." + base)) &&
        !siteBoundaries[rule].some(function(zone) {
          if (zone.indexOf("*.") === 0) return dnsDomainIs(host, "." + zone.slice(2));
          return host === zone || dnsDomainIs(host, "." + zone);
        }) &&
        (!selected || automaticRoutes.indexOf(selected) !== -1 || automaticRoutes.indexOf(rule) === -1)) {
      selected = rule;
      break;
    }
  }
  if (selected) {
    // The browser tries the second route only for eligible proxy failures.
    if (/^https?:/i.test(url) && fallbackDomains.indexOf(selected) !== -1) return "${proxy}; DIRECT";
    return "${proxy}";
  }

  return "DIRECT";
}`.trim();
}

const BADGE_STATES = Object.freeze({
  disabled: { text: "×", color: "#64748b", titleKey: "badgeDisabled" },
  unavailable: { text: "", color: "#64748b", titleKey: "badgeUnavailable" },
  loading: { text: "", color: "#d97706", titleKey: "badgeChecking" },
  direct: { text: "", color: "#15803d", titleKey: "badgeDirect" },
  routed: { text: "↗", color: "#2563eb", titleKey: "badgeRouted" },
  learned: { text: "+", color: "#0891b2", titleKey: "badgeTargetLearned" },
  issue: { text: "?", color: "#d97706", titleKey: "badgeIssueContinues" },
  unreachable: { text: "!", color: "#dc2626", titleKey: "badgeUnreachable" },
  down: { text: "!", color: "#dc2626", titleKey: "badgeOutageLikely" },
  gatewayError: { text: "!", color: "#b91c1c", titleKey: "badgeGatewayError" }
});

async function setConnectionBadge(stateName, tabId = null) {
  const state = BADGE_STATES[stateName] || BADGE_STATES.direct;
  try {
    await chrome.action.setBadgeText(actionTarget(tabId, { text: state.text }));
    await chrome.action.setBadgeBackgroundColor(actionTarget(tabId, { color: state.color }));
    await chrome.action.setTitle(actionTarget(tabId, { title: t(state.titleKey) }));
  } catch (error) {
    if (!Number.isInteger(tabId) || !/No tab with id/i.test(error?.message || "")) throw error;
    // A request can finish after its tab closes. Remove every tab-scoped trace
    // and treat the late badge update as a normal lifecycle race, not an
    // extension error that forces the user to reinstall after an update.
    tabMainHosts.delete(tabId);
    tabIssues.delete(tabId);
    tabRequestIssues.delete(tabId);
    tabConnectionResults.delete(tabId);
    tabRoutedHosts.delete(tabId);
    return false;
  }
  return true;
}

function connectionStateForTab(settings, tabId) {
  if (!settings.enabled) return "disabled";
  if (!Number.isInteger(tabId)) return settings.lastProxyError ? "gatewayError" : "unavailable";
  const host = tabMainHosts.get(tabId);
  if (!host) return "unavailable";
  const routedHosts = tabRoutedHosts.get(tabId);
  const routedDependency = routedHosts && [...routedHosts]
    .some((routedHost) => isRouted(routedHost, settings));
  if (settings.lastProxyError &&
      (isRouted(host, settings) || routedDependency)) return "gatewayError";
  if (tabConnectionResults.get(tabId) === "failed") return "unreachable";
  if (activeRequestIssues(tabId, settings).length > 0) return "issue";
  if (isRouted(host, settings) || routedDependency) return "routed";
  if (tabConnectionResults.get(tabId) === "loading") return "loading";
  if (!["success", "complete"].includes(tabConnectionResults.get(tabId))) return "unavailable";
  return "direct";
}

function markTabLoading(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  tabConnectionResults.set(tabId, "loading");
  tabRoutedHosts.delete(tabId);
}

function cancelSlowLoadWatchdog(tabId) {
  const watchdog = slowLoadWatchdogs.get(tabId);
  if (watchdog) {
    clearTimeout(watchdog.timer);
    slowLoadWatchdogs.delete(tabId);
  }
  clearSlowConnectionNotification(tabId).catch(() => {});
}

async function notifySlowConnection(tabId, host) {
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") return false;
  try {
    await chrome.notifications.create(`${SLOW_WAIT_NOTIFICATION_PREFIX}${tabId}`, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: t("slowWaitNotificationTitle"),
      message: t("slowWaitNotificationMessage", host),
      priority: 0
    });
    return true;
  } catch {
    return false;
  }
}

function clearSlowConnectionNotification(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return Promise.resolve(false);
  return chrome.notifications.clear(`${SLOW_WAIT_NOTIFICATION_PREFIX}${tabId}`).catch(() => false);
}

async function reportSlowPage(tabId, host, startedAt) {
  await sessionReady;
  const watchdog = slowLoadWatchdogs.get(tabId);
  if (!watchdog || watchdog.host !== host || watchdog.startedAt !== startedAt) return;
  slowLoadWatchdogs.delete(tabId);
  if (tabMainHosts.get(tabId) !== host || ["failed", "complete"].includes(tabConnectionResults.get(tabId))) return;

  const settings = await getSettings();
  if (!settings.enabled || isLocalHost(host) || isCovered(host, settings.ignoredDomains)) return;
  if (["failed", "complete"].includes(tabConnectionResults.get(tabId))) return;
  const activeIssue = tabIssues.get(tabId);
  if (activeIssue && activeIssue !== "detecting") return;

  const now = Date.now();
  await chrome.storage.local.set({
    lastIssueType: "slow_loading",
    lastIssueDomain: host,
    lastIssueError: "PAGE_LOAD_SLOW",
    lastIssueAt: new Date(now).toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("slow-page-detected", {
    tabId,
    host,
    elapsedMs: Math.max(0, now - startedAt)
  });
  await setIssueBadge(true, "slow_loading", tabId);
  await notifySlowConnection(tabId, host);
}

function startSlowLoadWatchdog(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const host = url
    ? updateTabMainHost(tabId, url)
    : tabMainHosts.get(tabId) || null;
  cancelSlowLoadWatchdog(tabId);
  if (!host || isLocalHost(host)) return;

  const startedAt = Date.now();
  const timer = setTimeout(() => {
    reportSlowPage(tabId, host, startedAt).catch(reportAsyncError);
  }, SLOW_PAGE_THRESHOLD_MS);
  if (typeof timer?.unref === "function") timer.unref();
  slowLoadWatchdogs.set(tabId, { host, startedAt, timer });
}

async function getTabContext(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return { tabId: null, host: null };
  await sessionReady;
  let host = tabMainHosts.get(tabId) || null;
  if (!host && typeof chrome.tabs?.get === "function") {
    try {
      const tab = await chrome.tabs.get(tabId);
      host = updateTabMainHost(tabId, firstHttpUrl(tab?.pendingUrl, tab?.url));
    } catch {}
  }
  return { tabId, host };
}

function activeRequestIssues(tabId, settings) {
  if (!settings.enabled) return [];
  return (tabRequestIssues.get(tabId) || []).filter((issue) =>
    isRouted(issue.host, settings) && !isCovered(issue.host, settings.ignoredDomains));
}

function recordRequestIssue(details, error) {
  const host = getRequestHost(details);
  const issues = (tabRequestIssues.get(details.tabId) || []).filter((issue) =>
    issue.host !== host || issue.requestType !== details.type);
  issues.push({ host, requestType: details.type, error, at: Date.now() });
  tabRequestIssues.set(details.tabId, issues.slice(-32));
  return issues.at(-1);
}

function successfulRequest(details) {
  return details.type === "websocket"
    ? details.statusCode === 101
    : details.statusCode >= 200 && details.statusCode < 400;
}

function requestScope(details) { return `${details.tabId}:${details.type}:${getRequestHost(details)}`; }
function supersededRequestFailure(details) {
  return Number.isInteger(details.failureSequence) && (requestSuccesses.get(requestScope(details)) || 0) > details.failureSequence;
}

async function settleRequestIssue(details) {
  if (details.tabId < 0 || !successfulRequest(details)) return false;
  const host = getRequestHost(details);
  const issues = tabRequestIssues.get(details.tabId) || [];
  const remaining = issues.filter((issue) => issue.host !== host || issue.requestType !== details.type);
  if (remaining.length === issues.length) return false;
  if (remaining.length) tabRequestIssues.set(details.tabId, remaining);
  else tabRequestIssues.delete(details.tabId);
  const settings = await getSettings();
  if (tabIssues.get(details.tabId) === "route_failed" && activeRequestIssues(details.tabId, settings).length === 0) {
    await clearTabIssue(details.tabId);
  }
  if (settings.lastIssueType === "route_failed" && settings.lastIssueDomain === host &&
      ![...tabRequestIssues.values()].some((entries) => entries.some((issue) => issue.host === host))) {
    await chrome.storage.local.set({ lastIssueType: null, lastIssueDomain: null, lastIssueError: null, lastIssueAt: null });
  }
  return true;
}

async function settleSlowPage(tabId) {
  await sessionReady;
  const settings = await getSettings();
  if (tabIssues.get(tabId) === "slow_loading") await clearTabIssue(tabId);
  if (settings.lastIssueType === "slow_loading" && settings.lastIssueDomain === tabMainHosts.get(tabId)) {
    await chrome.storage.local.set({ lastIssueType: null, lastIssueDomain: null, lastIssueError: null, lastIssueAt: null });
  }
}

async function trackCompletedRoute(details) {
  await Promise.all([routingSnapshotReady, sessionReady]);
  if (!Number.isInteger(details.tabId) || details.tabId < 0 || !routingSnapshot.enabled) {
    return false;
  }
  const host = getRequestHost(details);
  if (!host || !isRouted(host, routingSnapshot)) return false;
  const routedHosts = tabRoutedHosts.get(details.tabId) || new Set();
  const changed = !routedHosts.has(host);
  routedHosts.add(host);
  tabRoutedHosts.set(details.tabId, routedHosts);
  return changed;
}

function firstHttpUrl(...candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (["http:", "https:"].includes(parsed.protocol)) return candidate;
    } catch {}
  }
  return "";
}

function updateTabMainHost(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  let host = null;
  try {
    const parsed = new URL(url);
    if (["http:", "https:"].includes(parsed.protocol)) host = normalizeDomain(parsed.hostname);
  } catch {}
  if (host) tabMainHosts.set(tabId, host);
  else tabMainHosts.delete(tabId);
  return host;
}

async function refreshTrackedBadges(settings) {
  await sessionReady;
  await setConnectionBadge(connectionStateForTab(settings, null));
  const tabIds = [...tabMainHosts.keys()];
  const results = await Promise.allSettled(tabIds.map((tabId) => {
    if (tabIssues.get(tabId) === "route_failed" && activeRequestIssues(tabId, settings).length === 0) tabIssues.delete(tabId);
    const issueType = tabIssues.get(tabId);
    if (issueType) return setIssueBadge(settings.enabled, issueType, tabId);
    return setConnectionBadge(connectionStateForTab(settings, tabId), tabId);
  }));
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    tabMainHosts.delete(tabIds[index]);
    tabIssues.delete(tabIds[index]);
    tabRequestIssues.delete(tabIds[index]);
    tabConnectionResults.delete(tabIds[index]);
    tabRoutedHosts.delete(tabIds[index]);
  });
}

async function setIssueBadge(enabled, issueType, tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (issueType === "slow_loading" && tabConnectionResults.get(tabId) === "complete") return settleSlowPage(tabId);
  if (issueType === "route_failed" && activeRequestIssues(tabId, await getSettings()).length === 0) return clearTabIssue(tabId);
  tabIssues.set(tabId, issueType);
  const isDown = issueType === "globally_down";
  const isUnreachable = ["unreachable", "gateway_unavailable"].includes(issueType);
  await setConnectionBadge(
    enabled ? (isDown ? "down" : (isUnreachable ? "unreachable" : "issue")) : "disabled",
    tabId
  );
}

async function clearTabIssue(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  await sessionReady;
  tabIssues.delete(tabId);
  const settings = await getSettings();
  await setConnectionBadge(connectionStateForTab(settings, tabId), tabId);
}

async function refreshTabBadge(tabId) {
  await sessionReady;
  if (typeof chrome.tabs?.get === "function") {
    try {
      const tab = await chrome.tabs.get(tabId);
      updateTabMainHost(tabId, firstHttpUrl(tab?.pendingUrl, tab?.url));
      if (tab.status === "complete" && tabIssues.get(tabId) === "slow_loading") {
        tabConnectionResults.set(tabId, "complete");
        await settleSlowPage(tabId);
      }
    } catch (error) {
      if (!/No tab with id/i.test(error?.message || "")) throw error;
      tabMainHosts.delete(tabId);
      tabIssues.delete(tabId);
      tabRequestIssues.delete(tabId);
      tabConnectionResults.delete(tabId);
      tabRoutedHosts.delete(tabId);
      return;
    }
  }
  const settings = await getSettings();
  if (tabIssues.get(tabId) === "route_failed" && activeRequestIssues(tabId, settings).length === 0) tabIssues.delete(tabId);
  const issueType = tabIssues.get(tabId);
  if (issueType) await setIssueBadge(settings.enabled, issueType, tabId);
  else await setConnectionBadge(connectionStateForTab(settings, tabId), tabId);
}

async function applyProxy({ preserveProxyError = false } = {}) {
  const settings = await getSettings();
  const proxyChecks = [...mainProxyChecks].filter(([, check]) =>
    check.revision === userSettingsRevision && check.expiresAt > Date.now());

  if (!settings.enabled || !hasConfiguredProxy(settings) || (!settings.learnedDomains.length && !proxyChecks.length)) {
    await chrome.proxy.settings.clear({ scope: "regular" });
    await refreshTrackedBadges(settings);
    return { ok: true, enabled: settings.enabled };
  }

  const current = await chrome.proxy.settings.get({ incognito: false });
  if (["not_controllable", "controlled_by_other_extensions"].includes(current.levelOfControl)) {
    const message = t("proxyControlled");
    await chrome.storage.local.set({ lastProxyError: message });
    await setConnectionBadge("gatewayError");
    return { ok: false, enabled: true, error: message };
  }

  const config = {
    mode: "pac_script",
    pacScript: {
      data: buildPacScript(settings, await readAutoRouteOrigins(), proxyChecks),
      mandatory: true
    }
  };

  await chrome.proxy.settings.set({ value: config, scope: "regular" });
  if (!preserveProxyError) await chrome.storage.local.set({ lastProxyError: null });
  await refreshTrackedBadges({ ...settings, lastProxyError: preserveProxyError ? settings.lastProxyError : null });
  return { ok: true, enabled: true };
}

async function saveSettingsUnlocked(patch, { preserveProxyError = false, manualDomains = [] } = {}) {
  const current = await getSettings();
  const ignoredDomains = patch.ignoredDomains === undefined
    ? current.ignoredDomains
    : normalizeDomains(patch.ignoredDomains);
  const addedRoute = patch.addRoute === undefined ? null : SiteScope.normalize(patch.addRoute, normalizeDomain);
  if (patch.addRoute !== undefined && (!addedRoute || isLocalHost(SiteScope.base(addedRoute)) ||
      !SiteScope.base(addedRoute).includes("."))) throw new Error(t("invalidRouteDomain"));
  if (addedRoute && isCovered(SiteScope.base(addedRoute), ignoredDomains)) throw new Error(t("ignoredRouteDomain"));
  const learnedDomains = normalizeRoutes([
    ...(patch.learnedDomains === undefined ? current.learnedDomains : normalizeRoutes(patch.learnedDomains)),
    ...(addedRoute ? [addedRoute] : [])
  ])
    .filter((domain) => !isCovered(SiteScope.base(domain), ignoredDomains));
  // Only the explicitly listed fields are settable from a patch. Every other stored value
  // is carried over from the current settings or fixed, so a caller cannot write
  // a key it does not own -- the debug log above all, which belongs to the
  // batching queue. A new setting has to be added here deliberately; the tests
  // assert this object's key set against PERSISTED_DEFAULTS.
  const requestedProxyMode = patch.proxyMode === undefined ? current.proxyMode : patch.proxyMode;
  const proxyMode = normalizeProxyMode(requestedProxyMode);
  const requestedProxyType = patch.proxyType === undefined ? current.proxyType : patch.proxyType;
  const requestedProxyHost = patch.proxyHost === undefined ? current.proxyHost : patch.proxyHost;
  const requestedProxyPort = patch.proxyPort === undefined ? current.proxyPort : patch.proxyPort;
  const proxyType = proxyMode !== "custom" ? DEFAULT_SETTINGS.proxyType : normalizeProxyType(requestedProxyType);
  const proxyHost = proxyMode !== "custom"
    ? DEFAULT_SETTINGS.proxyHost
    : normalizeProxyHost(requestedProxyHost);
  const proxyPort = proxyMode !== "custom"
    ? DEFAULT_SETTINGS.proxyPort
    : normalizeProxyPort(requestedProxyPort);
  if (!proxyHost || !proxyPort) throw new Error(t("invalidProxySettings"));

  const next = {
    schemaVersion: DEFAULT_SETTINGS.schemaVersion,
    enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
    debugEnabled: patch.debugEnabled === undefined
      ? current.debugEnabled
      : Boolean(patch.debugEnabled),
    learnedDomains,
    autoSiteScope: typeof patch.autoSiteScope === "boolean" ? patch.autoSiteScope : current.autoSiteScope,
    ignoredDomains,
    proxyMode,
    proxyType,
    proxyHost,
    proxyPort,
    lastDetectedDomain: current.lastDetectedDomain && isCovered(current.lastDetectedDomain, ignoredDomains)
      ? null
      : current.lastDetectedDomain,
    lastDetectedAt: current.lastDetectedAt,
    lastProxyError: preserveProxyError ? current.lastProxyError : null,
    lastIssueType: current.lastIssueType,
    lastIssueDomain: current.lastIssueDomain,
    lastIssueError: current.lastIssueError,
    lastIssueAt: current.lastIssueAt,
    lastGlobalCheck: current.lastGlobalCheck,
    lastNotificationStatus: current.lastNotificationStatus,
    lastNotificationDomain: current.lastNotificationDomain,
    lastNotificationAt: current.lastNotificationAt,
    lastNotificationError: current.lastNotificationError,
    proxySetupReminderAt: current.proxySetupReminderAt,
    proxySetupFailureReminderAt: current.proxySetupFailureReminderAt,
    proxySetupReminderCount: current.proxySetupReminderCount
  };

  if (manualDomains.length) await clearAutoRouteOrigins(manualDomains);
  debugEnabledCache = next.debugEnabled;
  if (!next.debugEnabled) {
    debugBuffer = [];
    if (debugFlushTimer) {
      clearTimeout(debugFlushTimer);
      debugFlushTimer = null;
    }
  }
  await chrome.storage.local.set(next);
  const result = await applyProxy({ preserveProxyError });
  if (hasConfiguredProxy(next)) {
    await chrome.notifications.clear(PROXY_SETUP_NOTIFICATION_ID).catch(() => {});
  }
  return { ...next, applyResult: result };
}

function saveSettings(patch) {
  return queueSettingsMutation(() => saveSettingsUnlocked(patch));
}

async function getPublicState(tabId = null) {
  if (tabIssues.get(tabId) === "slow_loading") await refreshTabBadge(tabId);
  const settings = await getSettings();
  const issue = activeRequestIssues(tabId, settings).at(-1);
  const proxyState = await chrome.proxy.settings.get({ incognito: false });
  const stored = await chrome.storage.local.get({ debugLog: [] });
  return {
    ...settings,
    ...(Number.isInteger(tabId) && settings.lastIssueType === "route_failed" && !issue
      ? { lastIssueType: null, lastIssueDomain: null, lastIssueError: null, lastIssueAt: null } : {}),
    tabIssue: issue ? {
      ...issue,
      domain: issue.host,
      mainHost: tabMainHosts.get(tabId) || null,
      tabId
    } : null,
    clientFilterHost: settings.enabled ? tabClientFilterHosts.get(tabId) || null : null,
    debugLog: Array.isArray(stored.debugLog) ? stored.debugLog : [],
    levelOfControl: proxyState.levelOfControl,
    effectiveMode: proxyState.value?.mode ?? "unknown"
  };
}

function isRetryableError(details) {
  if (details.tabId < 0 || !RETRYABLE_TYPES.has(details.type)) return false;
  const error = matchingError(details, RETRYABLE_ERRORS);
  if (!error) return false;
  // ERR_FAILED stays refused in general: a blocked request, a cancelled
  // navigation and a dead connection all arrive as this one code. A script or
  // stylesheet is the exception, because learnAndRetry additionally requires
  // those to be same-origin, and a page's own script failing is not the
  // ambiguous case the refusal was written for.
  return error !== "ERR_FAILED" ||
    details.type === "websocket" ||
    SAME_ORIGIN_ONLY_TYPES.has(details.type);
}

function matchingError(details, candidates) {
  return candidates.find((error) => String(details.error || "").includes(error)) || null;
}

function matchingGatewayConnectionError(details) {
  return matchingError(details, GATEWAY_CONNECTION_ERRORS);
}

function browserOffline() {
  return globalThis.navigator?.onLine === false;
}

async function localGatewayAvailable() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(
      `http://${DEFAULT_SETTINGS.proxyHost}:${DEFAULT_SETTINGS.proxyPort}/health`,
      { method: "GET", cache: "no-store", signal: controller.signal }
    );
    return response.status === 204;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function selectedProxyAvailable(settings) {
  // Chrome exposes connection failure but not a safe generic health endpoint
  // for an arbitrary user-supplied proxy. Treat it as configured and use the
  // bounded direct-recovery path; only the bundled loopback helper has a health
  // URL and startup retry contract.
  return settings.proxyMode === "custom" ? null : localGatewayAvailable();
}

async function checkProxyStatus() {
  const settings = await getSettings();
  if (!hasConfiguredProxy(settings)) {
    return { status: "unconfigured", mode: "unset", configured: false, available: false };
  }

  const proxyState = await chrome.proxy.settings.get({ incognito: false });
  if (["not_controllable", "controlled_by_other_extensions"].includes(proxyState.levelOfControl)) {
    return {
      status: "control_error",
      mode: settings.proxyMode,
      configured: true,
      available: false
    };
  }
  if (!settings.enabled) {
    return {
      status: "disabled",
      mode: settings.proxyMode,
      configured: true,
      available: false
    };
  }
  if (settings.proxyMode === "custom") {
    return {
      status: "custom_configured",
      mode: "custom",
      configured: true,
      available: null
    };
  }

  const available = await localGatewayAvailable();
  return {
    status: available ? "local_ready" : "local_unavailable",
    mode: "local",
    configured: true,
    available
  };
}

// A small root fetch can succeed while Chrome's real navigation is repeatedly
// reset or fails at the transport layer. Only failed top-level navigations may
// outweigh that probe; generic cancellation and certificate errors cannot.
const MAIN_NAVIGATION_RECOVERY_ERRORS = new Set([
  "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_TIMED_OUT",
  "ERR_TIMED_OUT", "ERR_EMPTY_RESPONSE", "ERR_SSL_PROTOCOL_ERROR",
  "ERR_QUIC_PROTOCOL_ERROR", "ERR_HTTP2_PROTOCOL_ERROR"
]);

function registerDetectionCandidate(host, details, error) {
  const threshold = AUTO_LEARN_ERROR_THRESHOLDS[error];
  if (!threshold) return { ready: false, supported: false, count: 0 };
  const now = Date.now();
  for (const [candidateKey, candidate] of detectionCandidates) {
    if (now - candidate.lastAt > CANDIDATE_WINDOW_MS) detectionCandidates.delete(candidateKey);
  }
  const scope = details.type === "main_frame" ? "main" : "embedded";
  const key = `${scope}:${host}`;
  const previous = detectionCandidates.get(key);
  const count = previous && previous.error === error && now - previous.lastAt <= CANDIDATE_WINDOW_MS
    ? previous.count + 1
    : 1;
  const record = { count, lastAt: now, error };
  detectionCandidates.set(key, record);
  const required = details.type === "main_frame" ? threshold.main : threshold.embedded;
  return { ready: count >= required, supported: true, count, required, key, record };
}

function sanitizedProbeUrl(url) {
  const probeUrl = new URL(url);
  if (probeUrl.protocol === "ws:") probeUrl.protocol = "http:";
  if (probeUrl.protocol === "wss:") probeUrl.protocol = "https:";
  if (!["http:", "https:"].includes(probeUrl.protocol)) throw new Error(t("unsupportedProbe"));
  probeUrl.username = "";
  probeUrl.password = "";
  probeUrl.pathname = "/";
  probeUrl.search = "";
  probeUrl.hash = "";
  return probeUrl.toString();
}

async function acquireProbeSlot() {
  if (activeProbeCount < MAX_CONCURRENT_PROBES) {
    activeProbeCount += 1;
    return;
  }
  await new Promise((resolve) => probeWaiters.push(resolve));
}

function releaseProbeSlot() {
  // The slot is handed straight to the next waiter. Decrementing first would
  // let an unrelated caller claim the free slot before that waiter resumes,
  // pushing the number of live probes past MAX_CONCURRENT_PROBES.
  const next = probeWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeProbeCount = Math.max(0, activeProbeCount - 1);
}

async function probeOrigin(probeUrl, timeoutMs = DIRECT_PROBE_TIMEOUT_MS, {
  requireSuccess = false, allowRedirect = false, allowClientErrors = false
} = {}) {
  await acquireProbeSlot();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(probeUrl, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      headers: { Range: "bytes=0-0" },
      signal: controller.signal
    });
    controller.abort();
    if (!requireSuccess) return Boolean(response);
    return (response.status >= 200 && response.status < 300) ||
      (allowRedirect && response.type === "opaqueredirect") ||
      (allowClientErrors && response.status >= 400 && response.status < 500 && response.status !== 407);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    releaseProbeSlot();
  }
}

async function confirmMainProxyReachability(host, url, stillCurrent) {
  const probeUrl = sanitizedProbeUrl(url);
  const check = { origin: new URL(probeUrl).origin, revision: userSettingsRevision, expiresAt: 0 };
  try {
    const applied = await queueSettingsMutation(async () => {
      const settings = await getSettings();
      if (!stillCurrent() || browserOffline() || !settings.enabled || !hasConfiguredProxy(settings) ||
          isCovered(host, settings.ignoredDomains) || check.revision !== userSettingsRevision ||
          mainProxyChecks.get(host)?.revision === check.revision ||
          mainProxyChecks.size >= MAX_CONCURRENT_PROBES) return false;
      check.expiresAt = Date.now() + MAIN_PROXY_PROBE_LEASE_MS;
      mainProxyChecks.set(host, check);
      return (await applyProxy({ preserveProxyError: true })).ok;
    });
    if (!applied || !stillCurrent() || browserOffline() || check.revision !== userSettingsRevision ||
        Date.now() >= check.expiresAt) return false;

    const reachable = await probeOrigin(probeUrl, MAIN_PROXY_PROBE_TIMEOUT_MS, {
      requireSuccess: true, allowRedirect: true, allowClientErrors: probeUrl.startsWith("https:")
    });
    return reachable && Date.now() < check.expiresAt && check.revision === userSettingsRevision &&
      !browserOffline() && stillCurrent();
  } finally {
    if (mainProxyChecks.get(host) === check) {
      mainProxyChecks.delete(host);
      await queueSettingsMutation(() => applyProxy({ preserveProxyError: true }));
    }
  }
}

async function confirmManualRoutes(domains, requestedUrl, stillCurrent) {
  const settings = await getSettings();
  if (!settings.enabled || !hasConfiguredProxy(settings)) throw new Error(t("manualRouteProxyRequired"));
  if (browserOffline()) throw new Error(t("manualRouteOffline"));

  let enteredOrigin;
  if (typeof requestedUrl === "string" && requestedUrl.trim()) {
    try {
      const input = requestedUrl.trim();
      enteredOrigin = new URL(sanitizedProbeUrl(input.includes("://") ? input : "https://" + input));
    } catch {}
  }

  for (const rule of domains) {
    const base = SiteScope.base(rule);
    if (!base.includes(".") || isLocalHost(base)) throw new Error(t("invalidRouteDomain"));
    const enteredHost = enteredOrigin && normalizeDomain(enteredOrigin.hostname);
    const useEnteredOrigin = enteredHost && !isLocalHost(enteredHost) && SiteScope.matches(enteredHost, rule);
    const host = useEnteredOrigin ? enteredHost : base;
    if (isCovered(base, settings.ignoredDomains) || isCovered(host, settings.ignoredDomains)) {
      throw new Error(t("ignoredRouteDomain"));
    }
    const url = useEnteredOrigin ? enteredOrigin.href : "https://" + base + "/";
    if (!await confirmMainProxyReachability(host, url, stillCurrent)) {
      if (!stillCurrent()) throw new Error(t("manualRouteSettingsChanged"));
      if (browserOffline()) throw new Error(t("manualRouteOffline"));
      throw new Error(t("manualRouteProxyFailed"));
    }
  }
}

function directRequestResponds(url, timeoutMs = DIRECT_PROBE_TIMEOUT_MS) {
  let probeUrl;
  try {
    probeUrl = sanitizedProbeUrl(url);
  } catch {
    return Promise.resolve(false);
  }
  const now = Date.now();
  for (const [key, value] of directProbeCache) {
    if (now - value.at >= DIRECT_PROBE_CACHE_MS) directProbeCache.delete(key);
  }
  const cacheKey = `${timeoutMs}:${probeUrl}`;
  const cached = directProbeCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached.reachable);
  }
  const existing = directProbeInFlight.get(cacheKey);
  if (existing) return existing;
  const request = probeOrigin(probeUrl, timeoutMs)
    .then((reachable) => {
      directProbeCache.set(cacheKey, { at: Date.now(), reachable });
      return reachable;
    })
    .finally(() => {
      if (directProbeInFlight.get(cacheKey) === request) directProbeInFlight.delete(cacheKey);
    });
  directProbeInFlight.set(cacheKey, request);
  return request;
}

// HTTP-root checks can validate document routes, not socket-only routes.
function hasFamilyRequestIssues(family, allowMainFailure = false) {
  return [...tabRequestIssues.values()].some(issues =>
    issues.some(issue => routeFamily(issue.host) === family &&
      (!allowMainFailure || issue.requestType !== "main_frame")));
}
async function maybeRecheckAutomaticDirectRoute(details, afterRouteFailure = false) {
  const revision = userSettingsRevision;
  if (automaticDirectCheckBusy || activeProbeCount > 0 || details.tabId < 0 ||
      browserOffline() || details.type !== "main_frame" ||
      (!afterRouteFailure && (details.fromCache || !Number.isInteger(details.statusCode) ||
        details.statusCode < 200 || details.statusCode >= 300))) return false;
  let root;
  try { root = sanitizedProbeUrl(details.url); } catch { return false; }
  if (!root.startsWith("https://")) return false;
  const host = getRequestHost(details);
  const family = routeFamily(host);
  const origin = await autoRouteOrigin(host);
  const now = Date.now();
  const lastFailureCheck = origin?.failedDirectChecks?.[host];
  const tooSoon = afterRouteFailure
    ? now - Number(lastFailureCheck || 0) < FAILED_ROUTE_DIRECT_CHECK_INTERVAL_MS
    : now - Math.max(Number(origin?.learnedAt || 0), Number(origin?.lastDirectCheckAt || 0)) < AUTO_DIRECT_RECHECK_INTERVAL_MS;
  if (!origin || !Number.isFinite(origin.learnedAt) || origin.learnedAt <= 0 ||
      origin.requestType !== "main_frame" || origin.usesWebSocket || observedSocketFamilies.has(family) ||
      tooSoon) return false;
  // Do not treat an HTTP root as recovery evidence for a failing dependency.
  if (hasFamilyRequestIssues(family, afterRouteFailure)) return false;
  if (automaticDirectCheckBusy) return false;
  automaticDirectCheckBusy = true;
  const sameOrigin = value => value?.learnedAt === origin.learnedAt && value?.requestType === origin.requestType &&
    !value?.usesWebSocket && !observedSocketFamilies.has(family);
  let check;
  try {
    await queueRouteHealth(async () => {
      const origins = await readAutoRouteOrigins();
      if (!sameOrigin(origins[family])) return;
      origins[family] = afterRouteFailure
        ? { ...origins[family], failedDirectChecks: { ...origins[family].failedDirectChecks, [host]: now } }
        : { ...origins[family], lastDirectCheckAt: now };
      await chrome.storage.local.set({ [AUTO_ROUTE_ORIGINS_KEY]: origins });
    });
    const installed = await queueSettingsMutation(async () => {
      const settings = await getSettings();
      if (revision !== userSettingsRevision || !settings.enabled || !hasConfiguredProxy(settings) ||
          !settings.learnedDomains.includes(host) || hasSiteScope(host, settings.learnedDomains) ||
          !sameOrigin(await autoRouteOrigin(host))) return false;
      check = { expiresAt: Date.now() + AUTO_DIRECT_RECHECK_LEASE_MS, revision };
      automaticDirectChecks.set(host, check);
      return (await applyProxy({ preserveProxyError: afterRouteFailure })).ok;
    });
    if (!installed || Date.now() >= check.expiresAt) return false;
    // A failed route can rely on a normal HTTPS redirect from this origin.
    // The probe never follows it; the reloaded browser tab handles navigation.
    const probeOptions = { requireSuccess: true, allowRedirect: afterRouteFailure };
    const first = await probeOrigin(root, AUTO_DIRECT_RECHECK_TIMEOUT_MS, probeOptions);
    const second = first && Date.now() < check.expiresAt && revision === userSettingsRevision &&
      await probeOrigin(root, AUTO_DIRECT_RECHECK_TIMEOUT_MS, probeOptions);
    if (!second || Date.now() >= check.expiresAt || revision !== userSettingsRevision) {
      await appendDebug("automatic-direct-check", { host, reachable: false, decision: "keep-route" });
      return false;
    }
    const removed = await queueSettingsMutation(async () => {
      const settings = await getSettings();
      const currentOrigin = await autoRouteOrigin(host);
      if (revision !== userSettingsRevision || !settings.enabled || Date.now() >= check.expiresAt ||
          hasFamilyRequestIssues(family, afterRouteFailure) || !sameOrigin(currentOrigin) ||
          !settings.learnedDomains.includes(host) || hasSiteScope(host, settings.learnedDomains)) return false;
      automaticDirectChecks.delete(host);
      await saveSettingsUnlocked(
        { learnedDomains: settings.learnedDomains.filter(domain => domain !== host) },
        { preserveProxyError: afterRouteFailure }
      );
      return true;
    });
    if (removed) {
      await queueRouteHealth(async () => {
        const settings = await getSettings();
        const origins = await readAutoRouteOrigins();
        if (!sameOrigin(origins[family]) || settings.learnedDomains.some(domain => routeFamily(domain) === family)) return;
        const health = await readRouteHealth();
        delete origins[family]; delete health[family];
        await chrome.storage.local.set({ [AUTO_ROUTE_ORIGINS_KEY]: origins, [ROUTE_HEALTH_KEY]: health });
      });
      await appendDebug("automatic-route-returned-direct", { host, requestType: "main_frame", decision: "two-direct-https-responses" });
    }
    return removed;
  } finally {
    try {
      await queueSettingsMutation(async () => {
        if (automaticDirectChecks.get(host) === check) automaticDirectChecks.delete(host);
        await applyProxy({ preserveProxyError: afterRouteFailure });
      });
    } finally { automaticDirectCheckBusy = false; }
  }
}

async function recoverFailedAutomaticRoute(details, host, retryIfNeeded = false) {
  if (details.type !== "main_frame") return false;
  const tabId = details.tabId;
  const navigation = details.navigation;
  const revision = userSettingsRevision;
  const tabStillFailed = () => navigation === tabNavigationEpochs.get(tabId) &&
    tabMainHosts.get(tabId) === host && tabConnectionResults.get(tabId) === "failed" &&
    revision === userSettingsRevision;
  const disconnected = retryIfNeeded &&
    (details.offlineAtFailure || details.error === "net::ERR_INTERNET_DISCONNECTED");
  if (!tabStillFailed() || disconnected || !await maybeRecheckAutomaticDirectRoute(details, true)) {
    if (retryIfNeeded && tabStillFailed() && !failedRouteRetryTimers.has(tabId)) {
      const origin = await autoRouteOrigin(host);
      if (!tabStillFailed() || failedRouteRetryTimers.has(tabId) ||
          origin?.requestType !== "main_frame" || origin.usesWebSocket ||
          observedSocketFamilies.has(routeFamily(host))) return false;
      const timer = setTimeout(() => {
        failedRouteRetryTimers.delete(tabId);
        if (tabStillFailed()) {
          enqueueHostTask(details, () => recoverFailedAutomaticRoute(details, host));
        }
      }, FAILED_ROUTE_DIRECT_RETRY_MS);
      if (typeof timer?.unref === "function") timer.unref();
      failedRouteRetryTimers.set(tabId, timer);
    }
    return false;
  }
  if (!tabStillFailed()) return true;
  cancelGatewayRetry(tabId, "direct-access-restored", host);
  await clearTabIssue(tabId);
  const settings = await getSettings();
  if (settings.lastIssueDomain === host) {
    await chrome.storage.local.set({
      lastIssueType: null,
      lastIssueDomain: null,
      lastIssueError: null,
      lastIssueAt: null
    });
  }
  if (tabStillFailed()) await chrome.tabs.reload(tabId, { bypassCache: true });
  return true;
}

function enqueueHostTask(details, task) {
  const host = getRequestHost(details) || `tab-${details.tabId}`;
  const previous = learningQueues.get(host) || Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(task)
    .catch(reportAsyncError)
    .finally(() => {
      if (learningQueues.get(host) === current) learningQueues.delete(host);
    });
  learningQueues.set(host, current);
  return current;
}

function scheduleTabReload(tabId, delayMs = 1_500, scheduleReason = "main-route") {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const existing = reloadTimers.get(tabId);
  if (existing) {
    clearTimeout(existing.timer);
    appendDebug("reload-rescheduled", { tabId, delayMs, scheduleReason });
  } else {
    appendDebug("reload-scheduled", { tabId, delayMs, scheduleReason });
  }
  const timer = setTimeout(() => {
    reloadTimers.delete(tabId);
    if (scheduleReason === "main-route") {
      const recovery = tabRecoveryStates.get(tabId);
      if (recovery) recovery.rootReloadPending = false;
    }
    appendDebug("reload-fired", { tabId, scheduleReason });
    chrome.tabs.reload(tabId, { bypassCache: true })
      .then(() => appendDebug("reload-accepted", { tabId, scheduleReason }))
      .catch((error) => appendDebug("reload-failed", {
        tabId,
        scheduleReason,
        error: error.message
      }));
  }, delayMs);
  reloadTimers.set(tabId, { timer, scheduleReason });
}

function cancelTabReload(tabId, reason = "completed", expectedScheduleReason = null) {
  const scheduled = reloadTimers.get(tabId);
  if (!scheduled || (expectedScheduleReason && scheduled.scheduleReason !== expectedScheduleReason)) {
    return false;
  }
  clearTimeout(scheduled.timer);
  reloadTimers.delete(tabId);
  if (scheduled.scheduleReason === "main-route") {
    const recovery = tabRecoveryStates.get(tabId);
    if (recovery) recovery.rootReloadPending = false;
  }
  appendDebug("reload-cancelled", {
    tabId,
    reason,
    scheduleReason: scheduled.scheduleReason
  });
  return true;
}

function cancelGatewayRetry(tabId, reason = "completed", expectedHost = null) {
  const pending = gatewayRetryStates.get(tabId);
  if (!pending || (expectedHost && pending.host !== expectedHost)) return false;
  if (pending.timer) clearTimeout(pending.timer);
  gatewayRetryStates.delete(tabId);
  appendDebug("gateway-retry-cancelled", {
    tabId,
    host: pending.host,
    attempt: pending.attempt,
    reason
  });
  return true;
}

function scheduleGatewayRetry(details, host) {
  const tabId = details.tabId;
  if (!Number.isInteger(tabId) || tabId < 0 || !host) return false;

  const previous = gatewayRetryStates.get(tabId);
  if (previous && previous.host !== host) cancelGatewayRetry(tabId, "host-changed");
  const current = gatewayRetryStates.get(tabId);
  if (current?.timer) return true;
  const attempt = current?.attempt || 0;
  if (attempt >= GATEWAY_RETRY_DELAYS_MS.length) return false;

  const delayMs = GATEWAY_RETRY_DELAYS_MS[attempt];
  const retry = { host, attempt: attempt + 1, timer: null };
  retry.timer = setTimeout(async () => {
    retry.timer = null;
    try {
      const [tab, settings] = await Promise.all([chrome.tabs.get(tabId), getSettings()]);
      const activeHost = updateTabMainHost(tabId, firstHttpUrl(tab?.pendingUrl, tab?.url));
      if (activeHost !== host || !settings.enabled || !isRouted(host, settings)) {
        cancelGatewayRetry(tabId, "route-changed", host);
        return;
      }
      await appendDebug("gateway-retry-fired", { tabId, host, attempt: retry.attempt });
      await chrome.tabs.reload(tabId, { bypassCache: true });
    } catch (error) {
      cancelGatewayRetry(tabId, "reload-failed", host);
      await appendDebug("gateway-retry-failed", {
        tabId,
        host,
        attempt: retry.attempt,
        error: error.message
      });
    }
  }, delayMs);
  gatewayRetryStates.set(tabId, retry);
  appendDebug("gateway-retry-scheduled", { tabId, host, attempt: retry.attempt, delayMs });
  return true;
}

async function startAutoDirectRecovery(details, host, settings) {
  if (hasSiteScope(host, settings.learnedDomains)) return false;
  const origin = await autoRouteOrigin(host);
  if (!origin) return false;
  // Concurrent failures from the navigation that just taught this route are
  // not evidence that direct access recovered. Give the new PAC route time to
  // settle before any automatic direct-path trial can remove it again.
  if (Date.now() - Number(origin.learnedAt || 0) < AUTO_ROUTE_RECOVERY_GRACE_MS) return false;
  const family = routeFamily(host);
  const cooldown = directRecoveryCooldowns.get(family);
  if (cooldown && Date.now() - cooldown.at < DIRECT_RECOVERY_COOLDOWN_MS) return false;
  if (directRecoveryTrials.has(details.tabId)) return true;

  const previousDomains = settings.learnedDomains.filter((domain) => routeFamily(domain) === family);
  if (previousDomains.length === 0) return false;
  await saveSettings({
    learnedDomains: settings.learnedDomains.filter((domain) => routeFamily(domain) !== family)
  });
  directRecoveryTrials.set(details.tabId, {
    host,
    family,
    requestType: origin.requestType,
    previousDomains,
    startedAt: Date.now()
  });
  directRecoveryCooldowns.set(family, { at: Date.now() });
  await chrome.storage.local.set({
    lastIssueType: "direct_recovery",
    lastIssueDomain: host,
    lastIssueError: matchingGatewayConnectionError(details),
    lastIssueAt: new Date().toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("auto-route-direct-trial-started", {
    tabId: details.tabId,
    host,
    requestType: origin.requestType
  });
  await setIssueBadge(true, "direct_recovery", details.tabId);
  scheduleTabReload(details.tabId, 300, "direct-recovery");
  return true;
}

async function settleDirectRecoverySuccess(details) {
  const trial = directRecoveryTrials.get(details.tabId);
  const host = getRequestHost(details);
  if (!trial || routeFamily(host) !== trial.family || details.type !== trial.requestType) return false;
  directRecoveryTrials.delete(details.tabId);
  cancelTabReload(details.tabId, "direct-recovery-succeeded", "direct-recovery");
  await clearAutoRouteOrigin(host);
  await chrome.storage.local.set({
    lastProxyError: null,
    lastIssueType: "transient_reachable",
    lastIssueDomain: host,
    lastIssueError: null,
    lastIssueAt: new Date().toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("auto-route-removed-after-direct-success", {
    tabId: details.tabId,
    host,
    requestType: details.type
  });
  await setIssueBadge(true, "transient_reachable", details.tabId);
  return true;
}

async function settleDirectRecoveryFailure(details) {
  const trial = directRecoveryTrials.get(details.tabId);
  const host = getRequestHost(details);
  const matchesTrial = trial && routeFamily(host) === trial.family &&
    (details.type === trial.requestType || details.type === "main_frame");
  if (!matchesTrial) return false;
  directRecoveryTrials.delete(details.tabId);
  cancelTabReload(details.tabId, "direct-recovery-failed", "direct-recovery");
  const settings = await getSettings();
  recordRequestIssue(details, matchingError(details, RETRYABLE_ERRORS) || details.error || null);
  await saveSettings({
    learnedDomains: normalizeRoutes([...settings.learnedDomains, ...trial.previousDomains])
  });
  await chrome.storage.local.set({
    lastIssueType: "route_failed",
    lastIssueDomain: host,
    lastIssueError: matchingError(details, RETRYABLE_ERRORS) || details.error || null,
    lastIssueAt: new Date().toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("auto-route-direct-trial-failed", {
    tabId: details.tabId,
    host,
    requestType: details.type
  });
  await setIssueBadge(true, "route_failed", details.tabId);
  return true;
}

async function recoverTransientGatewayFailure(details) {
  if (details.type !== "main_frame") return false;
  const error = matchingGatewayConnectionError(details);
  const host = getRequestHost(details);
  if (!error || !host) return false;

  const settings = await getSettings();
  if (!settings.enabled || !isRouted(host, settings)) return false;
  if (await recoverFailedAutomaticRoute(details, host, true)) return true;
  // A proxy socket failure is evidence about the proxy, not the destination.
  // Arbitrary proxies have no generic health URL; unknown must stay unknown.
  const gatewayAvailable = error === "ERR_PROXY_CONNECTION_FAILED"
    ? false : await selectedProxyAvailable(settings);
  const directRecovery = gatewayAvailable !== false
    ? await startAutoDirectRecovery(details, host, settings)
    : false;
  const scheduled = gatewayAvailable === false && settings.proxyMode !== "custom"
    ? scheduleGatewayRetry(details, host) : false;
  const issueType = directRecovery
    ? "direct_recovery"
    : gatewayAvailable !== false ? "route_failed"
    : scheduled ? "gateway_recovering" : "gateway_unavailable";
  if (issueType === "route_failed") recordRequestIssue(details, error);
  await chrome.storage.local.set({
    lastProxyError: error,
    lastIssueType: issueType,
    lastIssueDomain: host,
    lastIssueError: error,
    lastIssueAt: new Date().toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("gateway-connection-failed", {
    tabId: details.tabId,
    host,
    error,
    gatewayAvailable,
    directRecovery,
    retryScheduled: scheduled
  });
  await setIssueBadge(true, issueType, details.tabId);
  return true;
}

function comparableMainHost(host) {
  return String(host || "").replace(/^www\./, "");
}

function hasActiveGlobalOutage(host, summary, now = Date.now()) {
  if (!host || summary?.status !== "likely_down") return false;
  const checkedAt = Date.parse(summary.checkedAt || "");
  return Number.isFinite(checkedAt) &&
    now - checkedAt >= 0 &&
    now - checkedAt < GLOBAL_OUTAGE_HOLD_MS &&
    comparableMainHost(summary.domain) === comparableMainHost(host);
}

function beginTabRecovery(tabId, mainHost, now = Date.now()) {
  if (!Number.isInteger(tabId) || tabId < 0 || !mainHost) return;
  tabRecoveryStates.set(tabId, {
    mainHost,
    expiresAt: now + RECOVERY_WINDOW_MS,
    rootReloadPending: true,
    settledReloads: 0
  });
}

function scheduleSettledRecoveryReload(details) {
  const tabId = details.tabId;
  const recovery = tabRecoveryStates.get(tabId);
  if (!recovery) return false;
  if (Date.now() > recovery.expiresAt) {
    tabRecoveryStates.delete(tabId);
    return false;
  }
  if (recovery.rootReloadPending) return false;
  if (Number.isInteger(details.frameId) && details.frameId !== 0) return false;

  const initiatorHost = details.initiator
    ? getRequestHost({ url: details.initiator })
    : null;
  if (!initiatorHost ||
      comparableMainHost(initiatorHost) !== comparableMainHost(recovery.mainHost)) {
    return false;
  }

  const existing = reloadTimers.get(tabId);
  if (existing?.scheduleReason !== "dependency-settled") {
    if (recovery.settledReloads >= MAX_SETTLED_RECOVERY_RELOADS) return false;
    recovery.settledReloads += 1;
  }
  scheduleTabReload(tabId, RECOVERY_SETTLE_DELAY_MS, "dependency-settled");
  return true;
}

function trackMainNavigation(details) {
  const recovery = tabRecoveryStates.get(details.tabId);
  if (!recovery) return;
  const host = getRequestHost(details);
  if (!host || comparableMainHost(host) !== comparableMainHost(recovery.mainHost)) {
    tabRecoveryStates.delete(details.tabId);
  }
}

async function flushLearnedNotifications() {
  learnedNotificationTimer = null;
  const domains = [...pendingLearnedNotifications].sort((a, b) => a.localeCompare(b));
  pendingLearnedNotifications.clear();
  if (domains.length === 0) return { ok: true, skipped: true };

  const id = `learned:${Date.now()}`;
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") {
    await chrome.storage.local.set({
      lastNotificationStatus: "denied",
      lastNotificationDomain: domains.at(-1),
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: t("notificationPermissionDenied")
    });
    return { ok: false, error: t("notificationPermissionDenied") };
  }

  try {
    const createdId = await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: domains.length === 1 ? t("learnedOneTitle") : t("learnedManyTitle", String(domains.length)),
      message: domains.length === 1
        ? t("learnedOneMessage", domains[0])
        : `${domains.slice(0, 3).join(", ")}${
            domains.length > 3 ? t("moreTargets", String(domains.length - 3)) : ""
          }.`,
      priority: 1
    });
    await chrome.storage.local.set({
      lastNotificationStatus: "created",
      lastNotificationDomain: domains.at(-1),
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: null
    });
    return { ok: true, id: createdId };
  } catch (error) {
    await chrome.storage.local.set({
      lastNotificationStatus: "failed",
      lastNotificationDomain: domains.at(-1),
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: error.message || t("notificationCreationFailed")
    });
    return { ok: false, error: error.message || t("notificationCreationFailed") };
  }
}

async function openProxySetup() {
  return chrome.tabs.create({
    url: chrome.runtime.getURL("popup.html?onboarding=1"),
    active: true
  });
}

async function notifyProxySetupRequired(reason = "install") {
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") return { ok: false, error: t("notificationPermissionDenied") };

  const now = Date.now();
  const state = await chrome.storage.local.get({
    proxySetupReminderAt: null,
    proxySetupFailureReminderAt: null,
    proxySetupReminderCount: 0
  });
  const previousAt = Date.parse(state.proxySetupFailureReminderAt || "");
  if (reason !== "install" && Number.isFinite(previousAt) &&
      now - previousAt < PROXY_SETUP_REMINDER_COOLDOWN_MS) {
    return { ok: true, skipped: true };
  }

  try {
    const id = await chrome.notifications.create(PROXY_SETUP_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: t("proxySetupNotificationTitle"),
      message: reason === "install"
        ? t("proxySetupNotificationInstallMessage")
        : t("proxySetupNotificationFailureMessage"),
      buttons: [{ title: t("proxySetupNotificationButton") }],
      priority: 1
    });
    await chrome.storage.local.set({
      proxySetupReminderAt: new Date(now).toISOString(),
      ...(reason === "install" ? {} : { proxySetupFailureReminderAt: new Date(now).toISOString() }),
      proxySetupReminderCount: Number(state.proxySetupReminderCount || 0) + 1,
      lastNotificationStatus: "created",
      lastNotificationAt: new Date(now).toISOString(),
      lastNotificationError: null
    });
    return { ok: true, id };
  } catch (error) {
    return { ok: false, error: error?.message || t("notificationCreationFailed") };
  }
}

function notifyLearnedDomain(domain) {
  pendingLearnedNotifications.add(domain);
  if (learnedNotificationTimer) clearTimeout(learnedNotificationTimer);
  learnedNotificationTimer = setTimeout(() => {
    flushLearnedNotifications().catch(reportAsyncError);
  }, 2_000);
  return Promise.resolve({ ok: true, scheduled: true });
}

function retryLearnedIframe(details, host) {
  if (details.type !== "sub_frame" || !Number.isInteger(details.tabId) || details.tabId < 0) return;
  const parentFrameId = Number.isInteger(details.parentFrameId) && details.parentFrameId >= 0
    ? details.parentFrameId
    : 0;
  chrome.scripting.executeScript({
    target: { tabId: details.tabId, frameIds: [parentFrameId] },
    args: [host],
    func: (targetHost) => {
      const roots = [document];
      while (roots.length > 0) {
        const root = roots.pop();
        for (const frame of root.querySelectorAll("iframe[src]")) {
          try {
            if (new URL(frame.src, location.href).hostname.toLowerCase() === targetHost) {
              frame.src = frame.src;
              return 1;
            }
          } catch {}
        }
        for (const element of root.querySelectorAll("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      return 0;
    }
  }).then(async (results) => {
    if (results?.[0]?.result === 1) {
      await appendDebug("iframe-retry", {
        tabId: details.tabId,
        host,
        matched: true,
        method: "parent-dom"
      });
      return;
    }

    if (!Number.isInteger(details.frameId) || details.frameId <= 0) {
      await appendDebug("iframe-retry", {
        tabId: details.tabId,
        host,
        matched: false,
        method: "parent-dom"
      });
      return;
    }

    const frameResults = await chrome.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [details.frameId] },
      args: [details.url],
      func: (targetUrl) => {
        location.replace(targetUrl);
        return 1;
      }
    });
    await appendDebug("iframe-retry", {
      tabId: details.tabId,
      host,
      matched: frameResults?.[0]?.result === 1,
      method: "frame-id"
    });
  }).catch((error) => appendDebug("iframe-retry-failed", {
    tabId: details.tabId,
    host,
    error: error.message
  }));
}

function scheduleInitiatorIframeRetry(details, learnedDomains) {
  if (!Number.isInteger(details.frameId) || details.frameId <= 0 || !details.initiator) return;
  let initiatorHost = null;
  try {
    initiatorHost = normalizeDomain(new URL(details.initiator).hostname);
  } catch {
    return;
  }
  if (!initiatorHost || !isLearned(initiatorHost, learnedDomains) ||
      isCovered(initiatorHost, routingSnapshot.ignoredDomains)) return;

  const key = `${details.tabId}:${initiatorHost}`;
  const existing = iframeRetryTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    iframeRetryTimers.delete(key);
    retryLearnedIframe({
      tabId: details.tabId,
      type: "sub_frame",
      parentFrameId: Number.isInteger(details.parentFrameId) ? details.parentFrameId : 0
    }, initiatorHost);
  }, 700);
  iframeRetryTimers.set(key, timer);
  appendDebug(existing ? "iframe-retry-rescheduled" : "iframe-retry-scheduled", {
    tabId: details.tabId,
    host: initiatorHost,
    learnedDependency: getRequestHost(details),
    delayMs: 700
  });
}

async function sendTestNotification() {
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") return { ok: false, error: t("notificationPermissionDenied") };
  const id = `test:${Date.now()}`;
  try {
    const createdId = await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: t("notificationTestTitle"),
      message: t("notificationTestMessage"),
      priority: 1
    });
    await chrome.storage.local.set({
      lastNotificationStatus: "created",
      lastNotificationDomain: null,
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: null
    });
    return {
      ok: true,
      id: createdId,
      warning: t("notificationAcceptedWarning")
    };
  } catch (error) {
    const message = error.message || t("notificationCreationFailed");
    await chrome.storage.local.set({
      lastNotificationStatus: "failed",
      lastNotificationDomain: null,
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: message
    });
    return { ok: false, error: message };
  }
}

async function notifyUnverifiedRemoval(domains) {
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") return { ok: false, error: t("notificationPermissionDenied") };
  try {
    const createdId = await chrome.notifications.create(`unverified:${Date.now()}`, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: t("unverifiedRemovedTitle"),
      message: domains.length === 1
        ? t("unverifiedRemovedOne", domains[0])
        : t("unverifiedRemovedMany", String(domains.length)),
      priority: 0
    });
    return { ok: true, id: createdId };
  } catch (error) {
    return { ok: false, error: error.message || t("notificationCreationFailed") };
  }
}

async function notifyLikelyGlobalOutage(domain) {
  const permission = typeof chrome.notifications.getPermissionLevel === "function"
    ? await chrome.notifications.getPermissionLevel()
    : "granted";
  if (permission !== "granted") {
    await chrome.storage.local.set({
      lastNotificationStatus: "denied",
      lastNotificationDomain: domain,
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: t("notificationPermissionDenied")
    });
    return { ok: false, error: t("notificationPermissionDenied") };
  }

  try {
    const createdId = await chrome.notifications.create(`outage:${domain}`, {
      type: "basic",
      iconUrl: "assets/icon-128.png",
      title: t("outageLikely"),
      message: t("outageNotificationMessage", domain)
    });
    await chrome.storage.local.set({
      lastNotificationStatus: "created",
      lastNotificationDomain: domain,
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: null
    });
    return { ok: true, id: createdId };
  } catch (error) {
    const message = error.message || t("notificationCreationFailed");
    await chrome.storage.local.set({
      lastNotificationStatus: "failed",
      lastNotificationDomain: domain,
      lastNotificationAt: new Date().toISOString(),
      lastNotificationError: message
    });
    return { ok: false, error: message };
  }
}

function getRequestHost(details) {
  try {
    return normalizeDomain(new URL(details.url).hostname);
  } catch {
    return null;
  }
}

async function recordCriticalClientFilter(details) {
  if (!CRITICAL_CLIENT_FILTER_TYPES.has(details.type)) return;
  await sessionReady;
  const host = getRequestHost(details);
  const initiatorHost = details.initiator
    ? getRequestHost({ url: details.initiator })
    : null;
  if (!host || host !== initiatorHost) return;

  const settings = await getSettings();
  const mainHost = tabMainHosts.get(details.tabId);
  if (!settings.enabled || (mainHost && mainHost !== host) ||
      details.navigation !== tabNavigationEpochs.get(details.tabId) ||
      tabClientFilterHosts.get(details.tabId) === host) return;

  const now = Date.now();
  const { origin, pathname } = new URL(details.url);
  // Keep resource identities in memory only. Query changes do not make a retry a second resource.
  const resource = origin + pathname;
  const previous = clientFilterCandidates.get(details.tabId);
  if (!previous || previous.host !== host || now - previous.at > CLIENT_FILTER_CANDIDATE_WINDOW_MS) {
    if (clientFilterCandidates.size >= 256) clientFilterCandidates.delete(clientFilterCandidates.keys().next().value);
    clientFilterCandidates.set(details.tabId, { host, at: now, resource });
    return appendDebug("client-filter-candidate", { tabId: details.tabId, requestType: details.type });
  }
  if (previous.resource === resource) return;

  clientFilterCandidates.delete(details.tabId);
  tabClientFilterHosts.set(details.tabId, host);
  await appendDebug("client-filter-resources-blocked", {
    tabId: details.tabId,
    requestType: details.type
  });
}

// A route is learned from a single failure, which is what keeps a DNS-blocked
// site fast to open. The cost is that a typo or a domain that no longer exists
// is learned just as eagerly and then stays. These records are how such a route
// gets taken back out without slowing the common case down.
//
// A route starts provisional. One main document that actually loads through the
// gateway confirms it, and a confirmed route is never pruned. A provisional
// route that has never once succeeded, and has failed on three separate
// navigations, becomes a candidate -- but it is only removed after a full day
// of observation, so a bad afternoon on a working site cannot delete it. The
// record lives in local storage rather than session storage precisely because
// that window outlives the browser.
//
// What deliberately does not count: a local gateway or proxy failure, and the
// extension's own recovery reloads. Neither says anything about the target, and
// counting them would let one broken helper empty the whole list.
const ROUTE_HEALTH_KEY = "routeHealth";
const PROVISIONAL_FAILURE_THRESHOLD = 3;
const PROVISIONAL_OBSERVATION_MS = 24 * 60 * 60_000;
const PROVISIONAL_FAILURE_GRACE_MS = 90_000;
let routeHealthQueue = Promise.resolve();

// www and the apex share one record, so a site learned under both aliases is
// judged once rather than twice from half the evidence.
function routeFamily(host) {
  return comparableMainHost(host);
}

function queueRouteHealth(task) {
  const current = routeHealthQueue.catch(() => {}).then(task);
  routeHealthQueue = current.catch(() => {});
  return current;
}

async function readRouteHealth() {
  const stored = await chrome.storage.local.get({ [ROUTE_HEALTH_KEY]: {} });
  const health = stored[ROUTE_HEALTH_KEY];
  return health && typeof health === "object" && !Array.isArray(health) ? health : {};
}

async function readAutoRouteOrigins() {
  const stored = await chrome.storage.local.get({ [AUTO_ROUTE_ORIGINS_KEY]: {} });
  const origins = stored[AUTO_ROUTE_ORIGINS_KEY];
  return origins && typeof origins === "object" && !Array.isArray(origins) ? origins : {};
}

async function markAutoRouteOrigin(host, requestType, now = Date.now(), siteRule = null) {
  const origins = await readAutoRouteOrigins();
  origins[routeFamily(host)] = { requestType, learnedAt: now };
  if (siteRule) origins[siteRule] = { requestType, learnedAt: now };
  await chrome.storage.local.set({ [AUTO_ROUTE_ORIGINS_KEY]: origins });
}

async function clearAutoRouteOrigins(hosts) {
  const [origins, health] = await Promise.all([readAutoRouteOrigins(), readRouteHealth()]);
  let changed = false;
  for (const host of hosts) {
    const family = routeFamily(host);
    changed = Object.hasOwn(origins, family) || Object.hasOwn(health, family) || changed;
    delete origins[family];
    delete health[family];
  }
  if (changed) {
    await chrome.storage.local.set({
      [AUTO_ROUTE_ORIGINS_KEY]: origins,
      [ROUTE_HEALTH_KEY]: health
    });
  }
  return changed;
}

function clearAutoRouteOrigin(host) {
  return queueRouteHealth(() => clearAutoRouteOrigins([host]));
}

async function autoRouteOrigin(host) {
  const origins = await readAutoRouteOrigins();
  return origins[routeFamily(host)] || null;
}

function markRouteProvisional(host, now, requestType) {
  return queueRouteHealth(async () => {
    const health = await readRouteHealth();
    const family = routeFamily(host);
    // Re-learning a family that is already tracked keeps its history; the point
    // of the observation window is that it cannot be reset by relearning.
    if (health[family]) return false;
    health[family] = {
      firstSeenAt: now,
      confirmed: false,
      failures: 0,
      lastFailureAt: 0,
      lastFailureTab: null,
      requiredType: requestType
    };
    await chrome.storage.local.set({ [ROUTE_HEALTH_KEY]: health });
    return true;
  });
}

function confirmRoute(host, requestType) {
  return queueRouteHealth(async () => {
    const [health, origins] = await Promise.all([readRouteHealth(), readAutoRouteOrigins()]);
    const family = routeFamily(host);
    const origin = origins[family];
    const record = health[family];
    // New automatic routes carry explicit provenance. A legacy health record
    // can still be confirmed as a main-frame route for migration compatibility,
    // but it never qualifies for automatic direct recovery without provenance.
    const requiredType = origin?.requestType || record?.requiredType || "main_frame";
    if ((!origin && !record) || requiredType !== requestType) return false;
    if (record?.confirmed) return false;
    health[family] = record
      ? { ...record, confirmed: true, failures: 0 }
      : {
          firstSeenAt: Date.now(),
          confirmed: true,
          failures: 0,
          lastFailureAt: 0,
          lastFailureTab: null,
          requiredType: requestType
        };
    await chrome.storage.local.set({ [ROUTE_HEALTH_KEY]: health });
    return true;
  });
}

function recordProvisionalFailure(host, tabId, now) {
  return queueRouteHealth(async () => {
    const health = await readRouteHealth();
    const family = routeFamily(host);
    const record = health[family];
    if (!record || record.confirmed) return false;
    // The extension reloads a tab itself while recovering a route. That second
    // failure is the same navigation seen twice, not new evidence.
    const sameNavigation = record.lastFailureTab === tabId &&
      Number.isFinite(record.lastFailureAt) &&
      now - record.lastFailureAt < PROVISIONAL_FAILURE_GRACE_MS;
    if (sameNavigation) return false;
    health[family] = {
      ...record,
      failures: (record.failures || 0) + 1,
      lastFailureAt: now,
      lastFailureTab: tabId
    };
    await chrome.storage.local.set({ [ROUTE_HEALTH_KEY]: health });
    return true;
  });
}

function pruneUnverifiedRoutes(now = Date.now()) {
  // Reading the records, removing the domains and dropping the records are one
  // step on the health queue. Splitting them let a route confirmed by another
  // tab in between be deleted anyway, on a decision taken before that success
  // existed. Holding the queue across saveSettings is safe because nothing on
  // the settings queue waits on this one -- markRouteProvisional is called by
  // learnAndRetry after the commit, not inside it.
  return queueRouteHealth(async () => {
    const health = await readRouteHealth();
    const doomed = new Set(Object.entries(health)
      .filter(([, record]) => record &&
        !record.confirmed &&
        (record.failures || 0) >= PROVISIONAL_FAILURE_THRESHOLD &&
        Number.isFinite(record.firstSeenAt) &&
        now - record.firstSeenAt >= PROVISIONAL_OBSERVATION_MS)
      .map(([family]) => family));
    if (doomed.size === 0) return [];

    // Reading the learned list, filtering it and writing it back has to be one
    // step on the settings queue as well. Splitting it wrote a snapshot taken
    // before whatever commitLearnedRoute added in between, which silently
    // dropped a target learned while the prune was running.
    const removed = await queueSettingsMutation(async () => {
      const latest = await getSettings();
      const doomedDomains = latest.learnedDomains.filter((domain) => doomed.has(routeFamily(domain)));
      if (doomedDomains.length === 0) return [];
      await saveSettingsUnlocked({
        learnedDomains: latest.learnedDomains.filter((domain) => !doomed.has(routeFamily(domain)))
      });
      return doomedDomains;
    });
    const remaining = { ...health };
    for (const family of doomed) delete remaining[family];
    await chrome.storage.local.set({ [ROUTE_HEALTH_KEY]: remaining });
    await appendDebug("unverified-route-pruned", {
      families: [...doomed],
      removed
    });
    // Nothing is sent anywhere and no global check runs: the decision is made
    // entirely from what this browser already observed. The notice counts
    // families rather than stored entries, because www and the apex are one site
    // to the person reading it even though two entries were removed.
    if (removed.length > 0) await notifyUnverifiedRemoval([...doomed]).catch(reportAsyncError);
    return removed;
  });
}

function commitLearnedRoute(host, details, error, stillCurrent) {
  return queueRouteHealth(() => queueSettingsMutation(async () => {
    const latest = await getSettings();
    if (!stillCurrent() || !latest.enabled || browserOffline() || isLocalHost(host) || isCovered(host, latest.ignoredDomains)) {
      return { added: false, skipped: true, learnedDomains: latest.learnedDomains };
    }
    if (isRouted(host, latest)) {
      return { added: false, skipped: false, learnedDomains: latest.learnedDomains };
    }

    const site = latest.autoSiteScope && details.type === "main_frame" ? SiteScope.root(host) : null;
    const siteRule = site && !isCovered(site, latest.ignoredDomains) ? "*." + site : null;
    const learnedDomains = normalizeRoutes([
      ...latest.learnedDomains,
      ...mainHostAliases(host, details.type),
      ...(siteRule ? [siteRule] : [])
    ]);
    const now = Date.now();
    await markAutoRouteOrigin(host, details.type, now, siteRule);
    await chrome.storage.local.set({
      learnedDomains,
      lastDetectedDomain: host,
      lastDetectedAt: new Date(now).toISOString(),
      lastProxyError: null,
      lastIssueType: details.type === "main_frame" ? "route_learned" : latest.lastIssueType,
      lastIssueDomain: details.type === "main_frame" ? host : latest.lastIssueDomain,
      lastIssueError: details.type === "main_frame" ? error : latest.lastIssueError,
      lastIssueAt: details.type === "main_frame" ? new Date(now).toISOString() : latest.lastIssueAt,
      lastGlobalCheck: details.type === "main_frame" ? null : latest.lastGlobalCheck
    });
    const applied = await applyProxy();
    return { added: true, skipped: false, learnedDomains, now, applied };
  }));
}

// ERR_FAILED is Chrome's catch-all: a request another extension blocked, a
// navigation the person cancelled and a connection that genuinely died all
// arrive as the same code. isRetryableError refuses it outside a WebSocket for
// that reason, and that refusal stays -- learning on it would route working
// sites. But refusing to act and refusing to speak are different decisions,
// and only the first one was intended. The page failed, the badge turned red
// and the popup explained nothing, which reads as the extension having no
// opinion. Naming the failure hands the choice back to the person.
async function reportGenericMainFrameFailure(details, settings) {
  if (!settings.enabled || !hasConfiguredProxy(settings)) return false;
  if (matchingError(details, RETRYABLE_ERRORS) !== "ERR_FAILED") return false;
  const host = getRequestHost(details);
  if (!host || isLocalHost(host) || isCovered(host, settings.ignoredDomains)) return false;
  if (isRouted(host, settings)) return false;
  await chrome.storage.local.set({
    lastIssueType: "generic_failure",
    lastIssueDomain: host,
    lastIssueError: "ERR_FAILED",
    lastIssueAt: new Date().toISOString(),
    lastGlobalCheck: null
  });
  await appendDebug("generic-main-frame-failure", { tabId: details.tabId, host });
  return true;
}

async function learnAndRetry(details) {
  if (browserOffline() || !isRetryableError(details)) return;
  const revision = userSettingsRevision;
  const navigation = tabNavigationEpochs.get(details.tabId);

  // The candidate counters and the reload cooldown decide this whole function,
  // and after a worker restart they live in session storage until this settles.
  await sessionReady;
  const settings = await getSettings();
  if (!settings.enabled || !hasConfiguredProxy(settings)) return;

  const host = getRequestHost(details);
  const error = matchingError(details, RETRYABLE_ERRORS);
  const initiatorHost = details.initiator
    ? getRequestHost({ url: details.initiator })
    : null;
  const mainHost = tabMainHosts.get(details.tabId) || null;
  const hasLearnedContext = [initiatorHost, mainHost]
    .some((contextHost) => contextHost && isRouted(contextHost, settings));
  const isTimeoutError = ["ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT"].includes(error);
  const isResetError = ["ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED"].includes(error);

  if (!host || isLocalHost(host) || isCovered(host, settings.ignoredDomains)) return;
  // A user-requested multi-continent check has stronger evidence than the next
  // automatic timeout from the still-open tab. Keep its result visible and do
  // not immediately relearn the route that the check just removed. The hold is
  // deliberately temporary: a later visit can be tested and learned normally
  // after the outage may have recovered.
  if (hasActiveGlobalOutage(host, settings.lastGlobalCheck)) {
    const scope = details.type === "main_frame" ? "main" : "embedded";
    detectionCandidates.delete(`${scope}:${host}`);
    await appendDebug("global-outage-learning-suppressed", {
      tabId: details.tabId,
      host,
      requestType: details.type,
      error
    });
    if (details.type === "main_frame") {
      await setIssueBadge(true, "globally_down", details.tabId);
    }
    return;
  }
  // Cross-origin dependency timeouts are eligible only when they belong to an
  // already routed page. A top-level timeout is independently verified. Both
  // paths still have to fail the sanitized direct-origin probe below before a
  // route is committed.
  if (isTimeoutError && details.type !== "main_frame" && !hasLearnedContext) return;
  if (DNS_RESOLUTION_ERRORS.has(error) &&
      !["main_frame", "sub_frame"].includes(details.type) &&
      !hasLearnedContext) return;
  // A cross-origin script or stylesheet is normally left alone: most of those
  // failures are ad and analytics hosts a content blocker stopped, not a route
  // worth learning. The exception is a page that is already routed, because the
  // interference that got the page learned reaches its dependencies too. A
  // reset belongs in that exception -- it is the most common signature of the
  // problem this extension exists for, and leaving it out let a routed page
  // load while the scripts its player needs kept failing directly.
  if (SAME_ORIGIN_ONLY_TYPES.has(details.type)) {
    const routedDependencyFailure = hasLearnedContext &&
      (DNS_RESOLUTION_ERRORS.has(error) || isTimeoutError || isResetError);
    if ((!initiatorHost || initiatorHost !== host) && !routedDependencyFailure) return;
  }

  if (isRouted(host, settings)) {
    if (supersededRequestFailure(details)) return;
    if (details.startedRouted === false && details.type !== "main_frame") {
      await appendDebug("pre-route-error-ignored", { tabId: details.tabId, host, requestType: details.type, error });
      scheduleSettledRecoveryReload(details);
      return;
    }
    const origin = await autoRouteOrigin(host);
    if (supersededRequestFailure(details)) return;
    const matchesAutomaticEvidence = origin?.requestType === details.type;
    if (matchesAutomaticEvidence) {
      const recoveryCandidate = registerDetectionCandidate(host, details, error);
      if (settings.proxyMode === "custom" && recoveryCandidate.ready &&
          await recoverFailedAutomaticRoute(details, host, true)) return;
      if (recoveryCandidate.ready && await selectedProxyAvailable(settings) &&
          await startAutoDirectRecovery(details, host, settings)) {
        return;
      }
    }
    if (details.type === "main_frame" || matchesAutomaticEvidence || details.startedRouted === true) {
      const issue = recordRequestIssue(details, error);
      // A sick gateway is not the target failing, and a tab the extension is
      // itself reloading is the same navigation seen again.
      const blamesTarget = !settings.lastProxyError &&
        !matchingGatewayConnectionError(details) &&
        !tabRecoveryStates.has(details.tabId);
      const counted = blamesTarget && matchesAutomaticEvidence
        ? await recordProvisionalFailure(host, details.tabId, Date.now())
        : false;
      if (counted) await pruneUnverifiedRoutes().catch(reportAsyncError);
      await appendDebug("learned-route-failed", {
        tabId: details.tabId,
        host,
        error: matchingError(details, RETRYABLE_ERRORS),
        blamesTarget,
        counted,
        requestType: details.type
      });
      if (!(tabRequestIssues.get(details.tabId) || []).includes(issue)) return;
      await chrome.storage.local.set({
        lastIssueType: "route_failed",
        lastIssueDomain: host,
        lastIssueError: matchingError(details, RETRYABLE_ERRORS),
        lastIssueAt: new Date().toISOString(),
        lastGlobalCheck: null
      });
      await setIssueBadge(true, "route_failed", details.tabId);
    }
    return;
  }

  const candidate = registerDetectionCandidate(host, details, error);
  await appendDebug("candidate", {
    tabId: details.tabId,
    host,
    requestType: details.type,
    error,
    count: candidate.count,
    required: candidate.required || null,
    supported: candidate.supported
  });
  if (!candidate.supported) {
    if (details.type === "main_frame") {
      await chrome.storage.local.set({
        lastIssueType: "transient_unverified",
        lastIssueDomain: host,
        lastIssueError: error,
        lastIssueAt: new Date().toISOString(),
        lastGlobalCheck: null
      });
      await setIssueBadge(true, "transient_unverified", details.tabId);
    }
    return;
  }
  if (!candidate.ready) {
    if (details.type === "main_frame") {
      await setIssueBadge(settings.enabled, "detecting", details.tabId);
    }
    return;
  }

  // Chrome has already attempted these dependency connections directly. Once
  // their initiator/main page is routed, a DNS failure (or the second generic
  // WebSocket failure required by the threshold) is sufficient evidence for a
  // provisional dependency route. Repeating an HTTP-root fetch adds no useful
  // evidence for a WebSocket and cost up to 4.5 seconds in real logs.
  const strongRoutedDependencyEvidence = hasLearnedContext && details.type !== "main_frame" &&
    (DNS_RESOLUTION_ERRORS.has(error) || (details.type === "websocket" && error === "ERR_FAILED"));
  const definitiveMainDnsFailure = details.type === "main_frame" &&
    ["ERR_NAME_NOT_RESOLVED", "ERR_NAME_RESOLUTION_FAILED"].includes(error);
  const skipProbe = strongRoutedDependencyEvidence || definitiveMainDnsFailure;
  const probeTimeout = details.type === "main_frame" ? MAIN_DIRECT_PROBE_TIMEOUT_MS
    : DNS_RESOLUTION_ERRORS.has(error) ? DNS_DIRECT_PROBE_TIMEOUT_MS : DIRECT_PROBE_TIMEOUT_MS;
  const directlyReachable = skipProbe
    ? false
    : await directRequestResponds(details.url, probeTimeout);
  await appendDebug("direct-check", {
    tabId: details.tabId,
    host,
    requestType: details.type,
    reachable: directlyReachable,
    skipped: skipProbe,
    reason: definitiveMainDnsFailure ? "navigation-dns-failure" : strongRoutedDependencyEvidence ? "routed-dependency" : "origin-verification",
    timeoutMs: skipProbe ? 0 : probeTimeout
  });
  // Completion may race this asynchronous probe. A successful real navigation
  // clears the candidate, so an old failure must not install a route afterward.
  if (detectionCandidates.get(candidate.key) !== candidate.record) return;
  const mainNavigationRecovery = details.type === "main_frame" &&
    MAIN_NAVIGATION_RECOVERY_ERRORS.has(error);
  const repeatedNavigationFailure = mainNavigationRecovery &&
    candidate.count >= Math.max(2, candidate.required);
  if (directlyReachable && !repeatedNavigationFailure) {
    // Keep the first failed navigation when the probe answers, so a second
    // genuine failure can resolve the contradiction without a manual route.
    if (!mainNavigationRecovery) detectionCandidates.delete(candidate.key);
    if (details.type === "main_frame") {
      await chrome.storage.local.set({
        lastIssueType: "transient_reachable",
        lastIssueDomain: host,
        lastIssueError: error,
        lastIssueAt: new Date().toISOString(),
        lastGlobalCheck: null
      });
      await setIssueBadge(true, "transient_reachable", details.tabId);
    }
    return;
  }
  if (directlyReachable && repeatedNavigationFailure) {
    await appendDebug("navigation-failure-overrides-probe", {
      tabId: details.tabId, host, error, count: candidate.count
    });
  }
  const stillCurrent = () => revision === userSettingsRevision &&
    navigation === tabNavigationEpochs.get(details.tabId) && detectionCandidates.get(candidate.key) === candidate.record;
  if (details.type === "main_frame") {
    const reachable = await confirmMainProxyReachability(host, details.url, stillCurrent);
    await appendDebug("learning-proxy-check", { tabId: details.tabId, host, reachable });
    if (!reachable) {
      if (stillCurrent()) detectionCandidates.delete(candidate.key);
      return;
    }
  }

  const committed = await commitLearnedRoute(host, details, error, stillCurrent);
  if (stillCurrent()) detectionCandidates.delete(candidate.key);
  if (committed.skipped || !committed.added) return;
  const { learnedDomains, now, applied } = committed;
  await markRouteProvisional(host, now, details.type);
  await appendDebug("learned", {
    tabId: details.tabId,
    host,
    requestType: details.type,
    learnedDomains,
    proxyApplied: applied.ok,
    proxyError: applied.error || null
  });
  if (!applied.ok) return;
  await setConnectionBadge("learned", details.tabId);
  await notifyLearnedDomain(host).catch(reportAsyncError);
  retryLearnedIframe(details, host);
  scheduleInitiatorIframeRetry(details, learnedDomains);

  // Normal gezinmede gömülü hedefler sayfayı yenilemez. Ancak ana hedef için
  // otomatik kurtarma başlatılmışsa, ilk yeniden yüklemede keşfedilen bağımlılıkları
  // kısa bir sakinleşme penceresinde toplar ve sınırlı bir ek deneme yapar.
  if (details.type !== "main_frame") {
    scheduleSettledRecoveryReload(details);
    return;
  }

  const retryKey = `${details.tabId}:main:${host}`;
  const lastRetry = retryCooldowns.get(retryKey) || 0;
  if (now - lastRetry < 60_000) return;
  retryCooldowns.set(retryKey, now);

  beginTabRecovery(details.tabId, host, now);
  // chrome.proxy.settings.set() above has already resolved, so the PAC is
  // active. A short hand-off is enough; the previous 1.5-second pause only
  // made every first recovery visibly slower.
  scheduleTabReload(details.tabId, MAIN_ROUTE_RELOAD_DELAY_MS, "main-route");
}

function summarizeGlobalMeasurement(domain, measurement) {
  const results = Array.isArray(measurement?.results) ? measurement.results : [];
  const finished = results.filter(({ result }) =>
    result?.status === "finished" && Number.isInteger(result?.statusCode));
  const targetFailures = results.filter(({ result }) =>
    result?.status === "failed" && result?.failureSource === "target");
  const locations = results.map(({ probe, result }) => ({
    country: probe?.country || "?",
    city: probe?.city || "",
    status: result?.status || "unknown",
    statusCode: Number.isInteger(result?.statusCode) ? result.statusCode : null
  }));

  let status = "inconclusive";
  if (finished.length >= 2) status = "online";
  else if (finished.length === 1) status = "regional";
  else if (targetFailures.length >= 2) status = "likely_down";

  return {
    domain,
    status,
    checkedAt: new Date().toISOString(),
    reachable: finished.length,
    total: results.length,
    locations
  };
}

function remainingBudget(deadline) {
  return deadline - Date.now();
}

async function globalCheckJson(url, deadline, options = {}) {
  const remaining = remainingBudget(deadline);
  if (remaining <= 0) throw new Error(t("globalTimedOut"));
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.min(GLOBAL_CHECK_REQUEST_TIMEOUT_MS, remaining)
  );
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    // The body is read while the same timeout is still armed, so a response
    // that streams slowly cannot outlive the budget either.
    const data = response.ok ? await response.json() : null;
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(t("globalTimedOut"));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function checkGlobalStatus(value, tabId = null) {
  const domain = normalizeDomain(value);
  if (!domain || isLocalHost(domain)) throw new Error(t("invalidPublicDomain"));

  const deadline = Date.now() + GLOBAL_CHECK_TOTAL_TIMEOUT_MS;
  const created = await globalCheckJson("https://api.globalping.io/v1/measurements", deadline, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({
      type: "http",
      target: domain,
      locations: [
        { continent: "EU", limit: 1 },
        { continent: "NA", limit: 1 },
        { continent: "AS", limit: 1 }
      ],
      measurementOptions: {
        protocol: "HTTPS",
        request: { method: "HEAD", path: "/" }
      }
    })
  });

  if (!created.ok) {
    throw new Error(created.status === 429
      ? t("globalRateLimited")
      : t("globalStartFailed"));
  }

  if (!created.data?.id) throw new Error(t("globalNoId"));

  let measurement = null;
  // Some probes need their full 15-second HTTP timeout before Globalping can
  // finish the measurement. A fixed twenty-poll cap stopped after roughly
  // twelve seconds, even though the overall 25-second budget was still open.
  // The deadline is the single bound; keep polling while that budget remains.
  while (Date.now() < deadline) {
    const resultResponse = await globalCheckJson(
      `https://api.globalping.io/v1/measurements/${created.data.id}`,
      deadline,
      { headers: { "Accept": "application/json" } }
    );
    if (!resultResponse.ok) throw new Error(t("globalReadFailed"));
    measurement = resultResponse.data;
    if (measurement?.status !== "in-progress") break;
    const pollDelay = Math.min(GLOBAL_CHECK_POLL_DELAY_MS, Math.max(0, remainingBudget(deadline)));
    await new Promise((resolve) => setTimeout(resolve, pollDelay));
  }

  if (!measurement || measurement.status === "in-progress") {
    throw new Error(t("globalTimedOut"));
  }

  const summary = summarizeGlobalMeasurement(domain, measurement);
  await chrome.storage.local.set({ lastGlobalCheck: summary });
  let settings = await getSettings();
  if (summary.status === "likely_down") {
    const aliases = new Set(mainHostAliases(domain));
    const learnedDomains = settings.learnedDomains.filter((host) => !aliases.has(host));
    const removedCount = settings.learnedDomains.length - learnedDomains.length;
    if (removedCount > 0) {
      const wasLastDetected = aliases.has(settings.lastDetectedDomain);
      settings = await saveSettings({ learnedDomains });
      if (wasLastDetected) {
        await chrome.storage.local.set({ lastDetectedDomain: null, lastDetectedAt: null });
        settings = { ...settings, lastDetectedDomain: null, lastDetectedAt: null };
      }
      await appendDebug("globally-down-route-removed", {
        tabId,
        domain,
        removedCount
      });
    }
    await setIssueBadge(settings.enabled, "globally_down", tabId);
    await notifyLikelyGlobalOutage(domain).catch(reportAsyncError);
  } else {
    if (settings.lastIssueDomain === domain) {
      await chrome.storage.local.set({
        lastIssueType: null,
        lastIssueDomain: null,
        lastIssueError: null,
        lastIssueAt: null
      });
    }
    if (Number.isInteger(tabId) && tabId >= 0) await clearTabIssue(tabId);
  }
  return summary;
}

async function clearIssueAfterSuccess(details) {
  if (details.tabId < 0 || details.type !== "main_frame") return;
  const host = getRequestHost(details);
  let settings = await getSettings();
  if (host && isRouted(host, settings) && settings.lastProxyError) {
    await chrome.storage.local.set({ lastProxyError: null });
    settings = { ...settings, lastProxyError: null };
  }
  const issueTime = Date.parse(settings.lastIssueAt || "");
  const recentSlowPageIssue =
    host &&
    settings.lastIssueType === "slow_loading" &&
    settings.lastIssueDomain === host &&
    tabConnectionResults.get(details.tabId) !== "complete" &&
    Number.isFinite(issueTime) &&
    Date.now() - issueTime < SLOW_PAGE_ISSUE_HOLD_MS;

  if (directRecoveryTrials.has(details.tabId)) {
    await setIssueBadge(settings.enabled, "direct_recovery", details.tabId);
    return;
  }

  if (recentSlowPageIssue) {
    await setIssueBadge(settings.enabled, "slow_loading", details.tabId);
    return;
  }

  if (activeRequestIssues(details.tabId, settings).length > 0) {
    await setIssueBadge(settings.enabled, "route_failed", details.tabId);
    return;
  }

  await clearTabIssue(details.tabId);
  if (!host || settings.lastIssueDomain !== host) return;

  await chrome.storage.local.set({
    lastIssueType: null,
    lastIssueDomain: null,
    lastIssueError: null,
    lastIssueAt: null,
    lastGlobalCheck: null
  });
}

async function initialize() {
  const existing = await chrome.storage.local.get(null);
  if (existing.lastIssueType === "client_filter_blocked") {
    const cleared = { lastIssueType: null, lastIssueDomain: null, lastIssueError: null, lastIssueAt: null };
    await chrome.storage.local.set(cleared);
    Object.assign(existing, cleared);
  }
  const freshInstall = !Object.hasOwn(existing, "schemaVersion");
  debugEnabledCache = Boolean(existing.debugEnabled);
  if (existing.schemaVersion !== DEFAULT_SETTINGS.schemaVersion) {
    await chrome.storage.local.set({
      schemaVersion: DEFAULT_SETTINGS.schemaVersion,
      learnedDomains: normalizeRoutes(existing.learnedDomains),
      autoSiteScope: Boolean(existing.autoSiteScope),
      ignoredDomains: normalizeDomains(existing.ignoredDomains),
      enabled: freshInstall ? true : Boolean(existing.enabled),
      debugEnabled: Boolean(existing.debugEnabled),
      proxyMode: freshInstall ? "unset" : existing.schemaVersion < 10
        ? "local"
        : normalizeProxyMode(existing.proxyMode),
      proxyType: normalizeProxyType(existing.proxyType),
      proxyHost: normalizeProxyHost(existing.proxyHost) || DEFAULT_SETTINGS.proxyHost,
      proxyPort: normalizeProxyPort(existing.proxyPort) || DEFAULT_SETTINGS.proxyPort,
      lastDetectedDomain: existing.lastDetectedDomain || null,
      lastDetectedAt: existing.lastDetectedAt || null,
      lastProxyError: null,
      lastIssueType: existing.lastIssueType || null,
      lastIssueDomain: existing.lastIssueDomain || null,
      lastIssueError: existing.lastIssueError || null,
      lastIssueAt: existing.lastIssueAt || null,
      lastGlobalCheck: existing.lastGlobalCheck || null,
      proxySetupReminderAt: existing.proxySetupReminderAt || null,
      proxySetupFailureReminderAt: existing.proxySetupFailureReminderAt || null,
      proxySetupReminderCount: Number(existing.proxySetupReminderCount || 0)
    });
  }
  await chrome.storage.local.remove([
    "dnsFallbackDomains",
    "lastDnsSyncStatus",
    "lastDnsSyncAt",
    "lastDnsSyncError"
  ]);
  await applyProxy();
}

let initializationPromise = null;
function ensureInitialized() {
  if (!initializationPromise) {
    initializationPromise = initialize().catch(async (error) => {
      initializationPromise = null;
      const message = error?.message || String(error);
      try { await chrome.storage.local.set({ lastProxyError: message }); } catch {}
      console.error("Automatic Access initialization failed", error);
      throw error;
    });
  }
  return initializationPromise;
}

// Run migration on every worker generation, not only in the short onInstalled
// event. This avoids a mixed popup/worker version leaving an unpacked update in
// Chrome's Errors state until the extension is removed and installed again.
ensureInitialized().catch(() => {});

chrome.runtime.onInstalled.addListener((details) => {
  return ensureInitialized()
    .then(async () => {
      if (details?.reason !== "install") return;
      await Promise.allSettled([
        openProxySetup(),
        notifyProxySetupRequired("install")
      ]);
    })
    .catch(() => {});
});

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId !== PROXY_SETUP_NOTIFICATION_ID) return;
  openProxySetup().catch(reportAsyncError);
});

chrome.notifications.onButtonClicked.addListener((notificationId) => {
  if (notificationId !== PROXY_SETUP_NOTIFICATION_ID) return;
  openProxySetup().catch(reportAsyncError);
});

chrome.runtime.onStartup.addListener(() => {
  ensureInitialized()
    .then(() => pruneUnverifiedRoutes())
    .catch(() => {});
});

chrome.proxy.onProxyError.addListener(async (details) => {
  const message = details?.error || t("localProxyFailed");
  await chrome.storage.local.set({ lastProxyError: message });
  await appendDebug("proxy-error", { error: message });
  const settings = await getSettings();
  await refreshTrackedBadges({ ...settings, lastProxyError: message });
});

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    const observation = requestRouteObservations.get(details.requestId);
    requestRouteObservations.delete(details.requestId);
    if (observation && observation.navigation !== tabNavigationEpochs.get(details.tabId)) return;
    details = {
      ...details,
      failureSequence: ++requestSequence,
      navigation: tabNavigationEpochs.get(details.tabId),
      offlineAtFailure: browserOffline()
    };
    if (observation && observation.host === getRequestHost(details)) details = { ...details, startedRouted: observation.routed };
    if (details.tabId < 0) return;
    if (details.type === "main_frame" && !NON_ACTIONABLE_REQUEST_ERRORS.has(String(details.error || ""))) {
      cancelSlowLoadWatchdog(details.tabId);
      updateTabMainHost(details.tabId, details.url);
      tabConnectionResults.set(details.tabId, "failed");
    }
    if (details.error === "net::ERR_BLOCKED_BY_CLIENT") {
      return enqueueHostTask(details, () => recordCriticalClientFilter(details));
    }
    if (NON_ACTIONABLE_REQUEST_ERRORS.has(String(details.error || ""))) return;
    const host = getRequestHost(details);
    appendDebug("request-error", {
      tabId: details.tabId,
      frameId: Number.isInteger(details.frameId) ? details.frameId : null,
      parentFrameId: Number.isInteger(details.parentFrameId) ? details.parentFrameId : null,
      host,
      requestType: details.type,
      error: details.error || null,
      initiatorHost: details.initiator ? getRequestHost({ url: details.initiator }) : null
    });
    return enqueueHostTask(details, async () => {
      if (await settleDirectRecoveryFailure(details)) return;
      if (details.offlineAtFailure || browserOffline() || details.error === "net::ERR_INTERNET_DISCONNECTED") {
        if (details.type === "main_frame") {
          detectionCandidates.delete(`main:${host}`);
          cancelGatewayRetry(details.tabId, "browser-offline");
          cancelTabReload(details.tabId, "browser-offline");
          if (host && routingSnapshot.enabled && isRouted(host, routingSnapshot)) {
            await recoverFailedAutomaticRoute(details, host, true);
          }
        }
        return;
      }
      if (await recoverTransientGatewayFailure(details)) return;
      if (details.type === "main_frame") {
        const settings = await getSettings();
        await setIssueBadge(settings.enabled, "unreachable", details.tabId);
        if (settings.enabled && !hasConfiguredProxy(settings)) {
          await appendDebug("proxy-setup-required", {
            tabId: details.tabId,
            host,
            error: details.error || null
          });
          await notifyProxySetupRequired("connection-failure");
          return;
        }
        await reportGenericMainFrameFailure(details, settings);
      }
      return learnAndRetry(details);
    });
  },
  { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }
);

chrome.webRequest.onCompleted.addListener(
  async (details) => {
    const observation = requestRouteObservations.get(details.requestId);
    requestRouteObservations.delete(details.requestId);
    if (observation && observation.navigation !== tabNavigationEpochs.get(details.tabId)) return;
    if (details.tabId >= 0 && successfulRequest(details) && isRouted(getRequestHost(details), routingSnapshot)) {
      if (requestSuccesses.size >= 4096) requestSuccesses.delete(requestSuccesses.keys().next().value);
      requestSuccesses.set(requestScope(details), ++requestSequence);
    }
    // Invalidate synchronously, before any asynchronous route bookkeeping, so
    // a pending origin probe cannot overrule this successful main navigation.
    if (details.type === "main_frame") {
      const host = getRequestHost(details);
      if (host) detectionCandidates.delete(`main:${host}`);
    }
    if (await settleDirectRecoverySuccess(details)) return;
    const routeChanged = await trackCompletedRoute(details);
    const completedHost = getRequestHost(details);
    const issueChanged = await settleRequestIssue(details);
    if (!details.fromCache && observation?.routed !== false && completedHost &&
        isRouted(completedHost, routingSnapshot)) {
      await confirmRoute(completedHost, details.type);
    }
    if (details.type !== "main_frame") {
      if (routeChanged || issueChanged) return refreshTabBadge(details.tabId).catch(reportAsyncError);
      return;
    }
    updateTabMainHost(details.tabId, details.url);
    if (tabConnectionResults.get(details.tabId) !== "complete") tabConnectionResults.set(details.tabId, "success");
    cancelGatewayRetry(details.tabId, "main-completed", getRequestHost(details));
    cancelTabReload(
      details.tabId,
      "main-completed",
      "main-route"
    );
    // The main document can complete before its scheduled route reload while
    // late dependencies are still being discovered. Keep the bounded recovery
    // window alive so a learned dependency can trigger one settled reload.
    if (completedHost && isRouted(completedHost, routingSnapshot) && successfulRequest(details)) {
      if (automaticRecheckCandidates.size >= 256) automaticRecheckCandidates.delete(automaticRecheckCandidates.keys().next().value);
      automaticRecheckCandidates.set(details.tabId, {
        tabId: details.tabId, type: "main_frame", url: sanitizedProbeUrl(details.url),
        statusCode: details.statusCode, fromCache: Boolean(details.fromCache),
        navigation: tabNavigationEpochs.get(details.tabId)
      });
    }
    const debugWrite = appendDebug("main-completed", {
      tabId: details.tabId,
      host: getRequestHost(details),
      statusCode: details.statusCode || null,
      fromCache: Boolean(details.fromCache)
    });
    const clearIssue = clearIssueAfterSuccess(details).catch(reportAsyncError);
    return Promise.all([debugWrite, clearIssue]);
  },
  { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }
);

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type !== "main_frame") {
      const host = getRequestHost(details);
      const mainHost = tabMainHosts.get(details.tabId);
      if (details.type === "websocket" && routingSnapshot.enabled && isRouted(host, routingSnapshot)) {
        const families = [routeFamily(host), ...routingSnapshot.learnedDomains.filter(rule =>
          rule.startsWith("*.") && SiteScope.matches(host, rule))];
        const fresh = families.filter(family => !observedSocketFamilies.has(family));
        if (fresh.length) {
          for (const family of fresh) observedSocketFamilies.add(family);
          queueRouteHealth(async () => {
            const origins = await readAutoRouteOrigins();
            const changed = fresh.filter(family => origins[family] && !origins[family].usesWebSocket);
            if (!changed.length) return;
            for (const family of changed) origins[family] = { ...origins[family], usesWebSocket: true };
            await chrome.storage.local.set({ [AUTO_ROUTE_ORIGINS_KEY]: origins });
            if (changed.some(family => origins[family].requestType === "main_frame")) {
              await queueSettingsMutation(() => applyProxy({ preserveProxyError: true }));
            }
          }).catch(reportAsyncError);
        }
      }
      if (details.requestId && details.tabId >= 0 && routingSnapshot.enabled &&
          (isRouted(host, routingSnapshot) || isRouted(mainHost, routingSnapshot))) {
        if (requestRouteObservations.size >= 4096) requestRouteObservations.delete(requestRouteObservations.keys().next().value);
        requestRouteObservations.set(details.requestId, { host, tabId: details.tabId, navigation: tabNavigationEpochs.get(details.tabId), routed: isRouted(host, routingSnapshot) });
      }
      return;
    }
    automaticRecheckCandidates.delete(details.tabId);
    clearTimeout(failedRouteRetryTimers.get(details.tabId));
    failedRouteRetryTimers.delete(details.tabId);
    tabRequestIssues.delete(details.tabId);
    tabNavigationEpochs.set(details.tabId, (tabNavigationEpochs.get(details.tabId) || 0) + 1);
    clientFilterCandidates.delete(details.tabId);
    tabClientFilterHosts.delete(details.tabId);
    const retry = gatewayRetryStates.get(details.tabId);
    const nextHost = getRequestHost(details);
    if (retry && retry.host !== nextHost) cancelGatewayRetry(details.tabId, "navigation-changed");
    updateTabMainHost(details.tabId, details.url);
    markTabLoading(details.tabId);
    trackMainNavigation(details);
    return clearTabIssue(details.tabId).catch(reportAsyncError);
  },
  { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }
);

chrome.tabs.onActivated.addListener(({ tabId }) => {
  refreshTabBadge(tabId).catch(reportAsyncError);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // During an uncommitted navigation Chrome keeps the previous page in
  // tab.url and exposes the destination in pendingUrl. Prefer that destination
  // so slow-load diagnosis starts before the first response commits.
  const url = firstHttpUrl(changeInfo?.url, tab?.pendingUrl, tab?.url);
  if (url) updateTabMainHost(tabId, url);
  if (changeInfo?.status === "loading") {
    markTabLoading(tabId);
    startSlowLoadWatchdog(tabId, url);
  } else if (changeInfo?.status === "complete") {
    cancelSlowLoadWatchdog(tabId);
    if (tabConnectionResults.get(tabId) !== "failed") tabConnectionResults.set(tabId, "complete");
    const candidate = automaticRecheckCandidates.get(tabId);
    automaticRecheckCandidates.delete(tabId);
    return settleSlowPage(tabId).then(() => refreshTabBadge(tabId)).then(() => {
      if (candidate && candidate.navigation === tabNavigationEpochs.get(tabId)) {
        return maybeRecheckAutomaticDirectRoute(candidate);
      }
    }).catch(reportAsyncError);
  }
  if (!url && !changeInfo?.status) return;
  refreshTabBadge(tabId).catch(reportAsyncError);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  automaticRecheckCandidates.delete(tabId);
  clearTimeout(failedRouteRetryTimers.get(tabId));
  failedRouteRetryTimers.delete(tabId);
  cancelGatewayRetry(tabId, "tab-removed");
  cancelSlowLoadWatchdog(tabId);
  tabIssues.delete(tabId);
  tabRequestIssues.delete(tabId);
  tabNavigationEpochs.delete(tabId);
  for (const scope of requestSuccesses.keys()) if (scope.startsWith(`${tabId}:`)) requestSuccesses.delete(scope);
  for (const [id, request] of requestRouteObservations) if (request.tabId === tabId) requestRouteObservations.delete(id);
  tabMainHosts.delete(tabId);
  tabConnectionResults.delete(tabId);
  tabRoutedHosts.delete(tabId);
  tabRecoveryStates.delete(tabId);
  clientFilterCandidates.delete(tabId);
  tabClientFilterHosts.delete(tabId);
  directRecoveryTrials.delete(tabId);
  cancelTabReload(tabId, "tab-removed");
  for (const [key, timer] of iframeRetryTimers) {
    if (key.startsWith(`${tabId}:`)) {
      clearTimeout(timer);
      iframeRetryTimers.delete(key);
    }
  }
  for (const key of retryCooldowns.keys()) {
    if (key.startsWith(`${tabId}:`)) retryCooldowns.delete(key);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    await ensureInitialized();
    switch (message?.type) {
      case "getState":
        return { ok: true, state: await getPublicState(message.tabId) };
      case "getTabContext":
        return { ok: true, ...(await getTabContext(message.tabId)) };
      case "checkProxyStatus":
        return { ok: true, result: await checkProxyStatus() };
      case "saveSettings":
      {
        const patch = message.patch || {};
        const revision = ++userSettingsRevision;
        const manualDomains = normalizeRoutes([
          ...(Array.isArray(patch.manualRouteDomains) ? patch.manualRouteDomains : []),
          ...(patch.addRoute === undefined ? [] : [patch.addRoute])
        ]);
        if (manualDomains.length) {
          const stillCurrent = () => revision === userSettingsRevision;
          const proxyFields = ["enabled", "proxyMode", "proxyType", "proxyHost", "proxyPort"];
          if (proxyFields.some(field => Object.hasOwn(patch, field))) throw new Error(t("manualRouteSettingsChanged"));
          await confirmManualRoutes(manualDomains, message.routeProbeUrl, stillCurrent);
          const state = await queueRouteHealth(() => queueSettingsMutation(() => {
            if (!stillCurrent()) throw new Error(t("manualRouteSettingsChanged"));
            if (browserOffline()) throw new Error(t("manualRouteOffline"));
            return saveSettingsUnlocked(patch, { manualDomains });
          }));
          return { ok: true, state };
        }
        const state = await saveSettings(patch);
        return { ok: true, state };
      }
      case "reapply":
        return { ok: true, result: await applyProxy(), state: await getPublicState() };
      case "checkGlobalStatus":
        return {
          ok: true,
          result: await checkGlobalStatus(
            message.domain,
            Number.isInteger(message.tabId) ? message.tabId : _sender.tab?.id
          )
        };
      case "testNotification":
        return { ok: true, result: await sendTestNotification() };
      case "clearDebugLog":
        debugBuffer = [];
        if (debugFlushTimer) {
          clearTimeout(debugFlushTimer);
          debugFlushTimer = null;
        }
        await debugWriteQueue;
        await chrome.storage.local.set({ debugLog: [] });
        return { ok: true };
      default:
        return { ok: false, error: t("unknownRequest") };
    }
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
