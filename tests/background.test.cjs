const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const listeners = {};
const storage = {};
// Fires once, in the middle of a routeHealth read, so a test can drive a second
// operation into the gap between another one's read and its write.
let onRouteHealthRead = null;
// chrome.storage.session survives a service worker restart but not a browser
// restart, so the harness keeps it in its own object outside the vm context.
const sessionStorage = {};
const storageWrites = [];
const scheduledDelays = [];
const globalPing = { create: "ok", result: "ok", resultDelayMs: 0, resultPolls: 0 };

let clockScale = 1;
let clockAnchorReal = Date.now();
let clockAnchorLogical = clockAnchorReal;

function logicalNow() {
  return clockAnchorLogical + (Date.now() - clockAnchorReal) * clockScale;
}

// Only timers scheduled after the change are affected, so switching scale never
// disturbs work already in flight.
function setClockScale(scale) {
  clockAnchorLogical = logicalNow();
  clockAnchorReal = Date.now();
  clockScale = scale;
}

// Jumps the clock the worker reads without disturbing timers already armed,
// which is how a twenty-four hour observation window is exercised in a test.
function advanceClock(logicalMs) {
  clockAnchorLogical = logicalNow() + logicalMs;
  clockAnchorReal = Date.now();
}

const ScaledDate = new Proxy(Date, {
  get(target, property, receiver) {
    if (property === "now") return () => Math.round(logicalNow());
    return Reflect.get(target, property, receiver);
  }
});

function realSetTimeout(handler, logicalDelay) {
  return setTimeout(handler, Math.max(0, Math.round(logicalDelay / clockScale)));
}

function scaledSetTimeout(handler, delay, ...args) {
  const logicalDelay = Number(delay) || 0;
  scheduledDelays.push({ at: Math.round(logicalNow()), delay: logicalDelay });
  return setTimeout(handler, Math.max(0, Math.round(logicalDelay / clockScale)), ...args);
}

function logicalSleep(logicalDelay, signal) {
  return new Promise((resolve, reject) => {
    const timer = realSetTimeout(resolve, logicalDelay);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      reject(error);
    });
  });
}

// Never settles; the caller's AbortSignal is the only way out.
function hangUntilAborted(signal) {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      reject(error);
    });
  });
}
const reloads = [];
const badgeTexts = [];
const badgeColors = [];
const actionTitles = [];
const missingActionTabIds = new Set();
const notifications = [];
const createdTabs = [];
const scriptExecutions = [];
const scriptExecutionResults = [0, 1];
let proxyConfig = null;
let clearCount = 0;
let measurementShouldBeDown = false;
let gatewayHealthAvailable = false;
let notificationPermission = "granted";
let notificationCreateError = null;
const directlyReachableHosts = new Set();
const directProbeUrls = [];
const learningProxyProbes = [];
const unreachableThroughLearningProxy = new Set();
let learningProxyHook = null;
let directProbeHook = null;
const directProbeStatuses = new Map();
const delayedProbeHosts = new Set();
const tabUrls = new Map();
const tabPendingUrls = new Map();
const tabStatuses = new Map();
let activeDirectProbes = 0;
let maxActiveDirectProbes = 0;
const testMessages = JSON.parse(fs.readFileSync(
  path.join(__dirname, "..", "_locales", "tr", "messages.json"),
  "utf8"
));

function getMessage(key, substitutions = []) {
  const values = Array.isArray(substitutions) ? substitutions : [substitutions];
  return (testMessages[key]?.message || "").replace(/\$(\d+)/g, (_match, index) =>
    String(values[Number(index) - 1] ?? ""));
}

const chrome = {
  i18n: {
    getMessage,
    getUILanguage() { return "tr-TR"; }
  },
  storage: {
    local: {
      async get(keysOrDefaults) {
        if (onRouteHealthRead &&
            keysOrDefaults && typeof keysOrDefaults === "object" &&
            Object.hasOwn(keysOrDefaults, "routeHealth")) {
          const hook = onRouteHealthRead;
          onRouteHealthRead = null;
          hook();
        }
        if (keysOrDefaults === null) return { ...storage };
        if (Array.isArray(keysOrDefaults)) {
          return Object.fromEntries(keysOrDefaults
            .filter((key) => Object.hasOwn(storage, key))
            .map((key) => [key, storage[key]]));
        }
        // The real API returns only the requested keys, falling back to the
        // supplied defaults. Returning the whole store would hide which keys
        // the background reads and writes.
        return Object.fromEntries(Object.entries(keysOrDefaults).map(([key, fallback]) =>
          [key, Object.hasOwn(storage, key) ? storage[key] : fallback]));
      },
      async set(values) {
        storageWrites.push(Object.keys(values));
        Object.assign(storage, values);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key];
      }
    },
    session: {
      async get(keysOrDefaults) {
        if (keysOrDefaults === null) return { ...sessionStorage };
        if (Array.isArray(keysOrDefaults)) {
          return Object.fromEntries(keysOrDefaults
            .filter((key) => Object.hasOwn(sessionStorage, key))
            .map((key) => [key, sessionStorage[key]]));
        }
        return Object.fromEntries(Object.entries(keysOrDefaults).map(([key, fallback]) =>
          [key, Object.hasOwn(sessionStorage, key) ? sessionStorage[key] : fallback]));
      },
      async set(values) { Object.assign(sessionStorage, values); },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete sessionStorage[key];
      }
    }
  },
  action: {
    async setBadgeText(details) {
      if (missingActionTabIds.has(details.tabId)) throw new Error(`No tab with id: ${details.tabId}.`);
      badgeTexts.push(details);
    },
    async setBadgeBackgroundColor(details) {
      if (missingActionTabIds.has(details.tabId)) throw new Error(`No tab with id: ${details.tabId}.`);
      badgeColors.push(details);
    },
    async setTitle(details) {
      if (missingActionTabIds.has(details.tabId)) throw new Error(`No tab with id: ${details.tabId}.`);
      actionTitles.push(details);
    }
  },
  notifications: {
    async getPermissionLevel() { return notificationPermission; },
    async clear() { return true; },
    async create(id, options) {
      if (notificationCreateError) throw new Error(notificationCreateError);
      notifications.push({ id, options });
      return id;
    },
    onClicked: {
      addListener(listener) { listeners.notificationClicked = listener; }
    },
    onButtonClicked: {
      addListener(listener) { listeners.notificationButtonClicked = listener; }
    }
  },
  proxy: {
    settings: {
      async get() {
        return {
          levelOfControl: "controlled_by_this_extension",
          value: proxyConfig || { mode: "system" }
        };
      },
      async set({ value }) {
        proxyConfig = value;
      },
      async clear() {
        proxyConfig = null;
        clearCount += 1;
      }
    },
    onProxyError: {
      addListener(listener) {
        listeners.proxyError = listener;
      }
    }
  },
  tabs: {
    async create(details) {
      createdTabs.push(details);
      return { id: 999, ...details };
    },
    async get(tabId) {
      return {
        id: tabId,
        url: tabUrls.get(tabId) || "chrome://newtab/",
        pendingUrl: tabPendingUrls.get(tabId),
        status: tabStatuses.get(tabId)
      };
    },
    async reload(tabId, options) {
      reloads.push({ tabId, options });
    },
    onActivated: {
      addListener(listener) {
        listeners.tabActivated = listener;
      }
    },
    onUpdated: {
      addListener(listener) {
        listeners.tabUpdated = listener;
      }
    },
    onRemoved: {
      addListener(listener) {
        listeners.tabRemoved = listener;
      }
    }
  },
  scripting: {
    async executeScript(details) {
      scriptExecutions.push(details);
      return [{ result: scriptExecutionResults.length ? scriptExecutionResults.shift() : 1 }];
    }
  },
  webRequest: {
    onErrorOccurred: {
      addListener(listener, filter) {
        listeners.requestError = listener;
        listeners.requestFilter = filter;
      }
    },
    onCompleted: {
      addListener(listener, filter) {
        listeners.requestCompleted = listener;
        listeners.completedFilter = filter;
      }
    },
    onBeforeRequest: {
      addListener(listener, filter) {
        listeners.beforeRequest = listener;
        listeners.beforeRequestFilter = filter;
      }
    }
  },
  runtime: {
    getURL(path) { return `chrome-extension://test/${path}`; },
    onInstalled: {
      addListener(listener) {
        listeners.installed = listener;
      }
    },
    onStartup: {
      addListener(listener) {
        listeners.startup = listener;
      }
    },
    onMessage: {
      addListener(listener) {
        listeners.message = listener;
      }
    },
    getManifest() {
      return { version: "3.1.0" };
    }
  }
};

const fetch = async (url, options = {}) => {
  if (String(url) === "http://127.0.0.1:1080/health") {
    if (gatewayHealthAvailable) return { ok: true, status: 204 };
    throw new Error("gateway health unavailable");
  }
  if (options.method === "GET" && options.headers?.Range === "bytes=0-0") {
    const host = new URL(url).hostname;
    const checks = JSON.parse(proxyConfig?.pacScript?.data.match(/var proxyChecks = (.+);/)?.[1] || "{}");
    if (Object.hasOwn(checks, host) && evaluatePac(proxyConfig.pacScript.data)(String(url), host) !== "DIRECT") {
      learningProxyProbes.push({ url: String(url), cache: options.cache, credentials: options.credentials });
      if (learningProxyHook) await learningProxyHook(host, options);
      if (unreachableThroughLearningProxy.has(host)) throw new Error("proxy route unavailable");
      return { ok: true, status: 200 };
    }
    directProbeUrls.push(String(url));
    if (directProbeHook) await directProbeHook(String(url), options);
    activeDirectProbes += 1;
    maxActiveDirectProbes = Math.max(maxActiveDirectProbes, activeDirectProbes);
    try {
      if (delayedProbeHosts.has(host)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (directlyReachableHosts.has(host)) {
        const status = directProbeStatuses.get(host) || 204;
        return status === 301 && options.redirect === "manual"
          ? { status: 0, type: "opaqueredirect" }
          : { ok: true, status };
      }
      throw new Error("direct probe failed");
    } finally {
      activeDirectProbes -= 1;
    }
  }
  if (options.method === "POST") {
    if (globalPing.create === "hang") return hangUntilAborted(options.signal);
    if (globalPing.create === "hangBody") {
      return { ok: true, status: 202, json: () => hangUntilAborted(options.signal) };
    }
    const request = JSON.parse(options.body);
    assert.equal(request.type, "http");
    assert.deepEqual(request.locations.map((location) => location.continent), ["EU", "NA", "AS"]);
    return { ok: true, status: 202, async json() { return { id: "test-measurement" }; } };
  }
  assert.match(String(url), /test-measurement$/);
  if (globalPing.result === "hang") return hangUntilAborted(options.signal);
  if (globalPing.result === "inProgress") {
    return {
      ok: true,
      status: 200,
      async json() {
        if (globalPing.resultDelayMs > 0) {
          await logicalSleep(globalPing.resultDelayMs, options.signal);
        }
        return { status: "in-progress", results: [] };
      }
    };
  }
  if (globalPing.result === "slowFinish") {
    globalPing.resultPolls += 1;
    if (globalPing.resultPolls <= 20) {
      return { ok: true, status: 200, async json() { return { status: "in-progress", results: [] }; } };
    }
  }
  return {
    ok: true,
    status: 200,
    async json() {
      if (measurementShouldBeDown) {
        return {
          status: "finished",
          results: [
            { probe: { country: "DE", city: "Berlin" }, result: { status: "failed", failureSource: "target" } },
            { probe: { country: "US", city: "Dallas" }, result: { status: "failed", failureSource: "target" } },
            { probe: { country: "JP", city: "Tokyo" }, result: { status: "failed", failureSource: "target" } }
          ]
        };
      }
      return {
        status: "finished",
        results: [
          { probe: { country: "DE", city: "Berlin" }, result: { status: "finished", statusCode: 200 } },
          { probe: { country: "US", city: "Dallas" }, result: { status: "finished", statusCode: 403 } },
          { probe: { country: "JP", city: "Tokyo" }, result: { status: "failed", failureSource: "target" } }
        ]
      };
    }
  };
};

const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
const loadRuntime = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

// Evaluating the worker into a fresh context, against the same chrome stub, is
// exactly what a service worker restart does: module memory is gone, storage is
// not. The listener assignments in the stub overwrite the previous set.
// Kept so a test can reach the worker's own functions directly. Driving a race
// through onStartup does not work: it runs applyProxy first, which widens the
// window so far that the operation under test has already finished.
let workerGlobal = null;
const workerNavigator = { onLine: true };

function startWorker() {
  workerGlobal = {
    chrome, console, URL, Map, Set, Promise, JSON, fetch,
    AbortController, clearTimeout,
    navigator: workerNavigator,
    Date: ScaledDate,
    setTimeout: scaledSetTimeout,
    importScripts(...files) {
      for (const file of files) vm.runInContext(loadRuntime(file), workerGlobal);
    }
  };
  vm.createContext(workerGlobal);
  vm.runInContext(source, workerGlobal);
}

startWorker();

function send(message) {
  return new Promise((resolve) => {
    const keepChannelOpen = listeners.message(message, {}, resolve);
    assert.equal(keepChannelOpen, true);
  });
}

function evaluatePac(data) {
  const pac = {
    Date: ScaledDate,
    isPlainHostName: (host) => !host.includes("."),
    shExpMatch: (host, pattern) => {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      return host.startsWith(prefix);
    },
    dnsDomainIs: (host, suffix) => host.endsWith(suffix)
  };
  vm.runInNewContext(data, pac);
  return pac.FindProxyForURL;
}

function assertBadge(details, tabId, text) {
  assert.equal(details?.tabId, tabId);
  assert.equal(details?.text, text);
}

function lastForTab(items, tabId) {
  return [...items].reverse().find((details) => details?.tabId === tabId);
}

async function waitForDebugFlush() {
  await new Promise((resolve) => setTimeout(resolve, 200));
}

(async () => {
  await listeners.installed({ reason: "install" });
  assert.equal(storage.enabled, true);
  assert.equal(storage.schemaVersion, 12);
  assert.equal(storage.proxyMode, "unset");
  // Updating an unconfigured installation must not silently opt it into the
  // bundled helper when a later schema migration runs.
  storage.schemaVersion = 10;
  await workerGlobal.initialize();
  assert.equal(storage.proxyMode, "unset");
  const unsetProxyStatus = await send({ type: "checkProxyStatus" });
  assert.equal(unsetProxyStatus.result.status, "unconfigured");
  assert.equal(createdTabs.length, 1);
  assert.match(createdTabs[0].url, /popup\.html\?onboarding=1$/);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].id, "proxy-setup-required");
  assert.match(notifications[0].options.message, /proxy/i);
  await listeners.notificationButtonClicked("proxy-setup-required", 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(createdTabs.length, 2);
  notifications.length = 0;
  createdTabs.length = 0;
  await listeners.requestError({
    tabId: 21,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    url: "https://blocked-on-first-run.example/",
    error: "net::ERR_NAME_NOT_RESOLVED"
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].id, "proxy-setup-required");
  assert.match(notifications[0].options.message, /ayarlanmadı/i);
  await listeners.requestError({
    tabId: 21,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    url: "https://blocked-on-first-run.example/",
    error: "net::ERR_NAME_NOT_RESOLVED"
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(notifications.length, 1);
  notifications.length = 0;
  assert.equal(storage.debugEnabled, false);
  assert.deepEqual([...storage.learnedDomains], []);
  assert.deepEqual([...storage.ignoredDomains], []);
  assert.equal(Object.hasOwn(storage, "dnsFallbackDomains"), false);
  // A late network event after a tab closes must not reject or create Chrome's
  // persistent Errors badge. This was the reason users had to remove and load
  // the unpacked extension again after otherwise valid updates.
  missingActionTabIds.add(404);
  assert.equal(await workerGlobal.setConnectionBadge("direct", 404), false);
  missingActionTabIds.delete(404);
  assert.deepEqual(
    [...listeners.requestFilter.urls],
    ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"]
  );

  const enabled = await send({
    type: "saveSettings",
    patch: {
      enabled: true,
      proxyMode: "local",
      debugEnabled: true,
      proxyPort: 1080,
      learnedDomains: ["https://Example.com/path", "example.com", "10.media.example.com"]
    }
  });

  assert.equal(enabled.ok, true);
  assert.deepEqual([...enabled.state.learnedDomains], ["10.media.example.com", "example.com"]);
  assert.equal(proxyConfig.mode, "pac_script");
  const findProxy = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(findProxy("https://example.com/", "example.com"), "SOCKS5 127.0.0.1:1080");
  // A host name whose labels merely look like a private address must not be
  // mistaken for one, or its learned route would silently never be applied.
  assert.equal(
    findProxy("https://10.media.example.com/", "10.media.example.com"),
    "SOCKS5 127.0.0.1:1080"
  );
  assert.equal(findProxy("https://cdn.example.com/video", "cdn.example.com"), "DIRECT");
  assert.equal(findProxy("https://portal.example/article", "portal.example"), "DIRECT");

  const customProxy = await send({
    type: "saveSettings",
    patch: {
      proxyMode: "custom",
      proxyType: "https",
      proxyHost: "proxy.example",
      proxyPort: 8443
    }
  });
  assert.equal(customProxy.state.proxyMode, "custom");
  assert.equal(customProxy.state.proxyType, "https");
  const customProxyStatus = await send({ type: "checkProxyStatus" });
  assert.equal(customProxyStatus.result.status, "custom_configured");
  assert.equal(
    evaluatePac(proxyConfig.pacScript.data)("https://example.com/", "example.com"),
    "HTTPS proxy.example:8443"
  );
  await send({ type: "saveSettings", patch: { proxyMode: "local" } });
  const missingLocalStatus = await send({ type: "checkProxyStatus" });
  assert.equal(missingLocalStatus.result.status, "local_unavailable");
  gatewayHealthAvailable = true;
  const healthyLocalStatus = await send({ type: "checkProxyStatus" });
  assert.equal(healthyLocalStatus.result.status, "local_ready");
  gatewayHealthAvailable = false;

  assert.equal(findProxy("chrome-extension://abc/popup.html", "abc"), "DIRECT");
  const private172Host = [172, 20, 1, 2].join(".");
  assert.equal(findProxy(`http://${private172Host}/`, private172Host), "DIRECT");
  assert.equal(findProxy("http://169.254.1.2/", "169.254.1.2"), "DIRECT");
  assert.equal(findProxy("http://[fd00::1]/", "[fd00::1]"), "DIRECT");
  assert.equal(findProxy("http://printer.local/", "printer.local"), "DIRECT");

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  await listeners.requestError({
    tabId: 42,
    frameId: 9,
    parentFrameId: 0,
    type: "sub_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://media-cdn.example/embed/video"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));

  assert.deepEqual([...storage.learnedDomains], ["media-cdn.example"]);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].id, /^learned:\d+$/);
  assert.match(notifications[0].options.message, /media-cdn\.example/);
  assert.equal(notifications[0].options.priority, 1);
  assert.equal(notifications[0].options.requireInteraction, undefined);
  assert.equal(storage.lastNotificationStatus, "created");
  assert.equal(reloads.length, 0);
  assert.equal(scriptExecutions.length, 2);
  assert.equal(scriptExecutions[0].args[0], "media-cdn.example");
  assert.deepEqual([...scriptExecutions[0].target.frameIds], [0]);
  assert.deepEqual([...scriptExecutions[1].target.frameIds], [9]);
  assert.equal(scriptExecutions[1].args[0], "https://media-cdn.example/embed/video");

  const ignored = await send({
    type: "saveSettings",
    patch: { learnedDomains: [], ignoredDomains: ["media-cdn.example"] }
  });
  assert.deepEqual([...ignored.state.learnedDomains], []);
  assert.deepEqual([...ignored.state.ignoredDomains], ["media-cdn.example"]);
  await listeners.requestError({
    tabId: 42,
    type: "sub_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://media-cdn.example/embed/again"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.deepEqual([...storage.learnedDomains], []);
  assert.equal(notifications.length, 1);

  await send({ type: "saveSettings", patch: { ignoredDomains: [] } });
  await listeners.requestError({
    tabId: 42,
    type: "sub_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://media-cdn.example/embed/restored"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.deepEqual([...storage.learnedDomains], ["media-cdn.example"]);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].id, /^learned:\d+$/);
  assert.notEqual(notifications[1].id, notifications[0].id);

  directlyReachableHosts.add("normal-available.example");
  await listeners.requestError({
    tabId: 54,
    type: "sub_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://normal-available.example/embed/content?token=test-value#fragment"
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(storage.learnedDomains.includes("normal-available.example"), false);
  assert.equal(notifications.length, 2);
  const sanitizedProbe = new URL(directProbeUrls.at(-1));
  assert.equal(sanitizedProbe.protocol, "https:");
  assert.equal(sanitizedProbe.hostname, "normal-available.example");
  assert.equal(sanitizedProbe.pathname, "/");
  assert.equal(sanitizedProbe.search, "");
  assert.equal(sanitizedProbe.hash, "");

  const transientReset = {
    tabId: 55, type: "main_frame", error: "net::ERR_CONNECTION_RESET",
    url: "https://normal-available.example/"
  };
  await listeners.requestError(transientReset);
  assert.equal(storage.learnedDomains.includes("normal-available.example"), false);
  assertBadge(lastForTab(badgeTexts, 55), 55, "?");
  assert.equal(notifications.length, 2);
  await listeners.requestCompleted({
    ...transientReset, statusCode: 200, fromCache: false
  });
  // A real success separates failures; it must clear the first candidate.
  await listeners.requestError(transientReset);
  assert.equal(storage.learnedDomains.includes("normal-available.example"), false);
  await listeners.requestCompleted({
    ...transientReset, statusCode: 200, fromCache: false
  });
  assertBadge(lastForTab(badgeTexts, 55), 55, "");
  assert.equal(lastForTab(badgeColors, 55)?.color, "#15803d");
  assert.match(lastForTab(actionTitles, 55)?.title, /doğrudan/i);

  directlyReachableHosts.add("slow-but-valid.example");
  await listeners.requestError({
    tabId: 56,
    type: "main_frame",
    error: "net::ERR_TIMED_OUT",
    url: "https://slow-but-valid.example/"
  });
  assert.equal(storage.learnedDomains.includes("slow-but-valid.example"), false);
  assert.equal(storage.lastIssueType, "transient_reachable");
  await listeners.requestCompleted({
    tabId: 56,
    type: "main_frame",
    url: "https://slow-but-valid.example/"
  });
  assert.equal(storage.lastIssueType, null);

  // A page can return its main HTML successfully while a required resource
  // keeps the browser tab loading. Surface that prolonged state without
  // learning or rerouting the target, and keep the diagnosis after the main
  // document eventually completes so the user can request a global check.
  setClockScale(100);
  try {
    const slowLoadingUrl = "https://slow-loading.example/content";
    tabUrls.set(60, "chrome://newtab/");
    tabPendingUrls.set(60, slowLoadingUrl);
    listeners.tabUpdated(
      60,
      { status: "loading" },
      {
        id: 60,
        status: "loading",
        url: "chrome://newtab/",
        pendingUrl: slowLoadingUrl
      }
    );
    await new Promise((resolve) => realSetTimeout(resolve, 13_000));
    assert.equal(storage.learnedDomains.includes("slow-loading.example"), false);
    assert.equal(storage.lastIssueType, "slow_loading");
    assert.equal(storage.lastIssueDomain, "slow-loading.example");
    assert.equal(storage.lastIssueError, "PAGE_LOAD_SLOW");
    assertBadge(lastForTab(badgeTexts, 60), 60, "?");
    const slowNotificationIndex = notifications.findIndex(({ id }) => id === "slow-wait:60");
    assert.notEqual(slowNotificationIndex, -1);
    assert.match(notifications[slowNotificationIndex].options.message, /çalışmayı sürdürüyor/i);
    notifications.splice(slowNotificationIndex, 1);

    await listeners.requestCompleted({
      tabId: 60,
      type: "main_frame",
      url: slowLoadingUrl,
      statusCode: 200,
      fromCache: false
    });
    assert.equal(storage.lastIssueType, "slow_loading");
    const tabContext = await send({ type: "getTabContext", tabId: 60 });
    assert.equal(tabContext.host, "slow-loading.example");
    await listeners.tabUpdated(
      60,
      { status: "complete" },
      { id: 60, status: "complete", url: slowLoadingUrl }
    );
    assert.equal(storage.lastIssueType, null, "completed page clears its slow-loading warning");
    assertBadge(lastForTab(badgeTexts, 60), 60, "");
    tabPendingUrls.delete(60);
  } finally {
    setClockScale(1);
  }

  await listeners.requestError({
    tabId: 59,
    type: "main_frame",
    error: "net::ERR_TIMED_OUT",
    url: "https://unreachable-timeout.example/"
  });
  assert.equal(storage.learnedDomains.includes("unreachable-timeout.example"), true);
  assert.equal(storage.learnedDomains.includes("www.unreachable-timeout.example"), true);
  assert.equal(storage.lastIssueType, "route_learned");
  let learnedSitePac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(
    learnedSitePac("https://api.unreachable-timeout.example/data", "api.unreachable-timeout.example"),
    "DIRECT"
  );
  assert.equal(
    learnedSitePac("https://unrelated.example/", "unrelated.example"),
    "DIRECT"
  );
  await send({
    type: "saveSettings",
    patch: { ignoredDomains: ["assets.unreachable-timeout.example"] }
  });
  learnedSitePac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(
    learnedSitePac("https://assets.unreachable-timeout.example/app.js", "assets.unreachable-timeout.example"),
    "DIRECT"
  );
  await send({ type: "saveSettings", patch: { ignoredDomains: [] } });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.equal(reloads.some((entry) => entry.tabId === 59), true);

  const learnedBeforeDependencyTimeout = [...storage.learnedDomains];
  await send({
    type: "saveSettings",
    patch: { learnedDomains: [...learnedBeforeDependencyTimeout, "routed-page.example"] }
  });
  listeners.beforeRequest({
    tabId: 57,
    type: "main_frame",
    url: "https://routed-page.example/"
  });
  await listeners.requestError({
    tabId: 57,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_TIMED_OUT",
    url: "https://slow-dependency.example/app.js",
    initiator: "https://routed-page.example/"
  });
  assert.equal(storage.learnedDomains.includes("slow-dependency.example"), true);
  assert.equal(new URL(directProbeUrls.at(-1)).hostname, "slow-dependency.example");
  gatewayHealthAvailable = true;
  await listeners.requestError({
    tabId: 57,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_TIMED_OUT",
    url: "https://slow-dependency.example/app.js",
    initiator: "https://routed-page.example/"
  });
  assert.equal(storage.learnedDomains.includes("slow-dependency.example"), true);
  assert.notEqual(storage.lastIssueType, "direct_recovery");
  gatewayHealthAvailable = false;

  const probesBeforeRoutedDnsDependency = directProbeUrls.length;
  await listeners.requestError({
    tabId: 57,
    frameId: 0,
    parentFrameId: -1,
    type: "image",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://dns-dependency.example/image.png",
    initiator: "https://routed-page.example/"
  });
  assert.equal(storage.learnedDomains.includes("dns-dependency.example"), true);
  assert.equal(directProbeUrls.length, probesBeforeRoutedDnsDependency);

  await listeners.requestError({
    tabId: 58,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_TIMED_OUT",
    url: "https://unrelated-slow-dependency.example/app.js",
    initiator: "https://ordinary-page.example/"
  });
  assert.equal(storage.learnedDomains.includes("unrelated-slow-dependency.example"), false);
  await send({ type: "saveSettings", patch: { learnedDomains: learnedBeforeDependencyTimeout } });

  const learnedBeforeResolutionError = [...storage.learnedDomains];
  await listeners.requestError({
    tabId: 7,
    type: "main_frame",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://resolution-error.example/"
  });
  assert.equal(storage.learnedDomains.includes("resolution-error.example"), true);
  assert.equal(storage.learnedDomains.includes("www.resolution-error.example"), true);
  assert.equal(storage.lastIssueType, "route_learned");
  assert.equal(storage.lastIssueDomain, "resolution-error.example");
  assertBadge(lastForTab(badgeTexts, 7), 7, "+");
  assert.equal(lastForTab(badgeColors, 7)?.color, "#0891b2");
  assert.match(lastForTab(actionTitles, 7)?.title, /öğrenildi/i);

  const globalStatus = await send({
    type: "checkGlobalStatus",
    domain: "resolution-error.example",
    tabId: 7
  });
  assert.equal(globalStatus.ok, true);
  assert.equal(globalStatus.result.status, "online");
  assert.equal(globalStatus.result.reachable, 2);
  assert.equal(storage.learnedDomains.includes("resolution-error.example"), true);
  assert.equal(storage.lastIssueType, null);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(notifications.length, 3);
  assert.match(notifications[2].id, /^learned:\d+$/);
  assert.equal(reloads.length, 2);
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "reload-cancelled" && entry.tabId === 55 && entry.reason === "main-completed"), false);
  assert.equal(listeners.completedFilter.types, undefined);
  assert.equal(listeners.beforeRequestFilter.types, undefined);
  assert.equal(listeners.beforeRequestFilter.urls.includes("wss://*/*"), true);

  measurementShouldBeDown = true;
  const lastDetectedBeforeGlobalDown = storage.lastDetectedDomain;
  const lastDetectedAtBeforeGlobalDown = storage.lastDetectedAt;
  await send({
    type: "saveSettings",
    patch: {
      learnedDomains: [
        ...learnedBeforeResolutionError,
        "globally-down.example",
        "www.globally-down.example"
      ]
    }
  });
  storage.lastDetectedDomain = "globally-down.example";
  storage.lastDetectedAt = new Date().toISOString();
  const downStatus = await send({
    type: "checkGlobalStatus",
    domain: "globally-down.example",
    tabId: 33
  });
  assert.equal(downStatus.result.status, "likely_down");
  assertBadge(badgeTexts.at(-1), 33, "!");
  assert.equal(notifications.length, 4);
  assert.equal(notifications[3].id, "outage:globally-down.example");
  assert.equal(notifications[3].options.title, "Genel kesinti olası");
  assert.match(notifications[3].options.message, /birden fazla dış noktadan/);
  assert.equal(storage.lastNotificationStatus, "created");
  assert.equal(storage.lastNotificationDomain, "globally-down.example");
  assert.equal(storage.lastNotificationError, null);
  assert.deepEqual([...storage.learnedDomains], learnedBeforeResolutionError);
  assert.equal(storage.lastDetectedDomain, null);
  assert.equal(storage.lastDetectedAt, null);
  assert.equal(storage.lastGlobalCheck.domain, "globally-down.example");
  assert.equal(storage.lastGlobalCheck.status, "likely_down");

  // The open failed tab must not immediately relearn the route that a
  // user-requested global outage check just removed.
  await listeners.requestError({
    tabId: 33,
    type: "main_frame",
    error: "net::ERR_CONNECTION_TIMED_OUT",
    url: "https://www.globally-down.example/"
  });
  assert.equal(storage.learnedDomains.includes("globally-down.example"), false);
  assert.equal(storage.learnedDomains.includes("www.globally-down.example"), false);
  assert.equal(storage.lastGlobalCheck.status, "likely_down");
  assert.equal(storage.lastIssueType, null);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "global-outage-learning-suppressed" &&
    entry.host === "www.globally-down.example"), true);

  notificationPermission = "denied";
  const deniedOutageStatus = await send({
    type: "checkGlobalStatus",
    domain: "denied-outage.example",
    tabId: 34
  });
  assert.equal(deniedOutageStatus.result.status, "likely_down");
  assert.equal(notifications.length, 4);
  assert.equal(storage.lastNotificationStatus, "denied");
  assert.equal(storage.lastNotificationDomain, "denied-outage.example");
  assert.match(storage.lastNotificationError, /bildirim izni kapalı/i);

  notificationPermission = "granted";
  notificationCreateError = "outage notification backend failed";
  const failedOutageStatus = await send({
    type: "checkGlobalStatus",
    domain: "failed-outage.example",
    tabId: 35
  });
  assert.equal(failedOutageStatus.result.status, "likely_down");
  assert.equal(notifications.length, 4);
  assert.equal(storage.lastNotificationStatus, "failed");
  assert.equal(storage.lastNotificationDomain, "failed-outage.example");
  assert.match(storage.lastNotificationError, /backend failed/);
  notificationCreateError = null;
  storage.lastDetectedDomain = lastDetectedBeforeGlobalDown;
  storage.lastDetectedAt = lastDetectedAtBeforeGlobalDown;

  tabUrls.set(44, "https://direct.example/");
  await listeners.requestCompleted({
    tabId: 44,
    type: "main_frame",
    statusCode: 200,
    url: "https://direct.example/"
  });
  listeners.tabActivated({ tabId: 44 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertBadge(badgeTexts.at(-1), 44, "");
  assert.equal(badgeColors.at(-1)?.color, "#15803d");
  assert.match(actionTitles.at(-1)?.title, /doğrudan/i);
  await listeners.requestCompleted({
    tabId: 44,
    type: "image",
    statusCode: 200,
    url: "https://media-cdn.example/asset"
  });
  assertBadge(lastForTab(badgeTexts, 44), 44, "↗");
  assert.equal(lastForTab(badgeColors, 44)?.color, "#2563eb");
  assert.match(lastForTab(actionTitles, 44)?.title, /yerel geçid/i);
  listeners.tabActivated({ tabId: 45 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertBadge(badgeTexts.at(-1), 45, "");
  assert.equal(badgeColors.at(-1)?.color, "#64748b");
  assert.match(actionTitles.at(-1)?.title, /kullanılamaz/i);
  listeners.tabActivated({ tabId: 33 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertBadge(badgeTexts.at(-1), 33, "!");

  listeners.beforeRequest({ tabId: 33, type: "main_frame", url: "https://other.example/" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertBadge(badgeTexts.at(-1), 33, "");
  assert.match(actionTitles.at(-1)?.title, /bekleniyor/i);
  tabUrls.set(33, "chrome://settings/");
  listeners.tabUpdated(33, { url: "chrome://settings/" }, { url: "chrome://settings/" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertBadge(lastForTab(badgeTexts, 33), 33, "");

  await listeners.requestCompleted({
    tabId: 55,
    type: "main_frame",
    url: "https://normal-available.example/"
  });
  assert.equal(storage.lastIssueType, null);
  assert.equal(storage.lastGlobalCheck.status, "likely_down");
  assert.equal(storage.lastDetectedDomain, "resolution-error.example");
  assert.equal(reloads.length, 2);
  const learnedProxy = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(learnedProxy("https://media-cdn.example/embed/video", "media-cdn.example"), "SOCKS5 127.0.0.1:1080");
  assert.equal(learnedProxy("https://portal.example/", "portal.example"), "DIRECT");

  await listeners.requestError({
    tabId: 88,
    type: "main_frame",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://another-resolution-error.example/"
  });
  assert.equal(storage.learnedDomains.includes("another-resolution-error.example"), true);
  await listeners.requestCompleted({
    tabId: 88,
    type: "main_frame",
    url: "https://another-resolution-error.example/"
  });
  await send({ type: "saveSettings", patch: { learnedDomains: learnedBeforeResolutionError } });

  await new Promise((resolve) => setTimeout(resolve, 0));
  const requestErrorCountBeforeIgnored = storage.debugLog.filter((entry) =>
    entry.event === "request-error").length;
  await listeners.requestError({
    tabId: 42,
    type: "image",
    error: "net::ERR_BLOCKED_BY_CLIENT",
    url: "https://ads.example.net/banner.png"
  });
  await listeners.requestError({
    tabId: 42,
    type: "xmlhttprequest",
    error: "net::ERR_ABORTED",
    url: "https://cancelled.example.net/request"
  });
  await listeners.requestError({
    tabId: 42,
    type: "image",
    error: "net::ERR_BLOCKED_BY_ORB",
    url: "https://browser-filter.example.net/image"
  });
  await listeners.requestError({
    tabId: 42,
    type: "font",
    error: "net::ERR_CACHE_MISS",
    url: "https://cache-event.example.net/font"
  });
  await listeners.requestError({
    tabId: -1,
    type: "xmlhttprequest",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://probe.example.net/check"
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([...storage.learnedDomains], learnedBeforeResolutionError);
  assert.equal(storage.debugLog.filter((entry) =>
    entry.event === "request-error").length, requestErrorCountBeforeIgnored);

  const filterPage = { tabId: 451, type: "main_frame", url: "https://app-shell.example/" };
  await listeners.beforeRequest(filterPage);
  await listeners.requestCompleted({ ...filterPage, statusCode: 200 });
  const filterRequest = {
    tabId: 451,
    type: "script",
    error: "net::ERR_BLOCKED_BY_CLIENT",
    url: "https://app-shell.example/assets/app.js",
    initiator: "https://app-shell.example/"
  };
  const badgeCountBeforeFilter = badgeTexts.length;
  const reloadCountBeforeFilter = reloads.length;
  await listeners.requestError(filterRequest);
  await listeners.requestError({ ...filterRequest, url: filterRequest.url + "?retry=1" });
  assert.equal((await send({ type: "getState", tabId: 451 })).state.clientFilterHost, null);
  await listeners.requestError({ ...filterRequest, url: "https://app-shell.example/assets/other.js" });
  assert.equal((await send({ type: "getState", tabId: 451 })).state.clientFilterHost, "app-shell.example");
  assert.equal((await send({ type: "getState", tabId: 42 })).state.clientFilterHost, null);
  assert.notEqual(storage.lastIssueType, "client_filter_blocked");
  assert.deepEqual([...storage.learnedDomains], learnedBeforeResolutionError);
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "client-filter-resources-blocked" &&
    entry.tabId === 451 && entry.requestType === "script"), true);
  assert.equal(badgeTexts.slice(badgeCountBeforeFilter).some((badge) => badge.tabId === 451 && badge.text === "?"), false);
  assert.equal(reloads.length, reloadCountBeforeFilter);
  await listeners.beforeRequest(filterPage);
  assert.equal((await send({ type: "getState", tabId: 451 })).state.clientFilterHost, null);
  await listeners.requestCompleted({ ...filterPage, statusCode: 200 });

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  await listeners.requestError({
    tabId: 42,
    type: "websocket",
    error: "net::ERR_CONNECTION_RESET",
    url: "wss://realtime.example/socket",
    initiator: "https://portal.example/"
  });
  assert.deepEqual([...storage.learnedDomains], ["realtime.example"]);
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "learned" &&
    entry.host === "realtime.example" &&
    entry.requestType === "websocket"), true);

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  directlyReachableHosts.add("socket-api.example");
  await listeners.requestError({
    tabId: 42,
    type: "websocket",
    error: "net::ERR_FAILED",
    url: "wss://socket-api.example/connect",
    initiator: "https://portal.example/"
  });
  assert.deepEqual([...storage.learnedDomains], []);
  await listeners.requestError({
    tabId: 42,
    type: "websocket",
    error: "net::ERR_FAILED",
    url: "wss://socket-api.example/connect",
    initiator: "https://portal.example/"
  });
  assert.deepEqual([...storage.learnedDomains], []);
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "direct-check" &&
    entry.host === "socket-api.example" &&
    entry.reachable === true), true);
  directlyReachableHosts.delete("socket-api.example");

  await listeners.requestError({
    tabId: 42,
    type: "xmlhttprequest",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://tracker.resolution-error.example/pixel"
  });
  assert.deepEqual([...storage.learnedDomains], []);

  tabUrls.set(42, "https://routed-app.example/");
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["routed-app.example", "www.routed-app.example"] }
  });
  listeners.beforeRequest({
    tabId: 42,
    type: "main_frame",
    url: "https://routed-app.example/"
  });
  await listeners.requestError({
    tabId: 42,
    type: "xmlhttprequest",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://api.routed-app.example/bootstrap",
    initiator: "https://routed-app.example/"
  });
  await listeners.requestError({
    tabId: 42,
    type: "script",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://static.routed-app.example/application.js",
    initiator: "https://routed-app.example/"
  });
  assert.deepEqual(
    [...storage.learnedDomains],
    [
      "api.routed-app.example",
      "routed-app.example",
      "static.routed-app.example",
      "www.routed-app.example"
    ]
  );

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  const reloadCountBeforeApp = reloads.length;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await listeners.requestError({
      tabId: 77,
      type: "main_frame",
      error: "net::ERR_CONNECTION_RESET",
      url: "https://app-suite.example/"
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.deepEqual([...storage.learnedDomains], ["app-suite.example", "www.app-suite.example"]);
  assert.equal(reloads.length, reloadCountBeforeApp + 1);

  await listeners.requestError({
    tabId: 77,
    frameId: 0,
    type: "xmlhttprequest",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://api.app-suite.example/v1/config",
    initiator: "https://www.app-suite.example"
  });
  await listeners.requestError({
    tabId: 77,
    frameId: 0,
    type: "image",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://assets.app-suite.example/bootstrap.png",
    initiator: "https://app-suite.example/"
  });
  await listeners.requestCompleted({
    tabId: 77,
    type: "main_frame",
    url: "https://app-suite.example/",
    statusCode: 200,
    fromCache: false
  });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.deepEqual(
    [...storage.learnedDomains],
    [
      "api.app-suite.example",
      "app-suite.example",
      "assets.app-suite.example",
      "www.app-suite.example"
    ]
  );
  assert.equal(reloads.length, reloadCountBeforeApp + 2);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(notifications.length, 5);
  assert.match(notifications.at(-1).options.title, /hedef/);
  assert.equal(notifications.at(-1).options.requireInteraction, undefined);
  assert.equal(storage.debugLog.some((entry) => entry.event === "learned"), true);
  assert.equal(storage.debugLog.some((entry) => entry.event === "reload-fired"), true);
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "reload-rescheduled" &&
    entry.scheduleReason === "dependency-settled"), true);
  assert.equal(storage.debugLog.some((entry) => entry.event === "main-completed"), true);

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  const reloadCountBeforeEarlyCompletion = reloads.length;
  await listeners.requestError({
    tabId: 78,
    type: "main_frame",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://early-completion.example/"
  });
  await listeners.requestCompleted({
    tabId: 78,
    type: "main_frame",
    url: "https://early-completion.example/",
    statusCode: 200,
    fromCache: false
  });
  await listeners.requestError({
    tabId: 78,
    frameId: 0,
    type: "xmlhttprequest",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://api.early-completion.example/bootstrap",
    initiator: "https://early-completion.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.deepEqual(
    [...storage.learnedDomains],
    [
      "api.early-completion.example",
      "early-completion.example",
      "www.early-completion.example"
    ]
  );
  assert.equal(reloads.length, reloadCountBeforeEarlyCompletion + 1);
  assert.equal(reloads.at(-1).tabId, 78);
  assert.equal(
    storage.debugLog.some((entry) =>
      entry.event === "reload-fired" && entry.scheduleReason === "dependency-settled"),
    true
  );

  const reloadCountBeforeThirdDependency = reloads.length;
  await listeners.requestError({
    tabId: 78,
    frameId: 0,
    type: "image",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://media.early-completion.example/preview",
    initiator: "https://early-completion.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.equal(reloads.length, reloadCountBeforeThirdDependency + 1);
  assert.equal(reloads.at(-1).tabId, 78);
  await listeners.requestError({
    tabId: 78,
    frameId: 0,
    type: "xmlhttprequest",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://final.early-completion.example/data",
    initiator: "https://early-completion.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.equal(reloads.length, reloadCountBeforeThirdDependency + 2);
  await listeners.requestError({
    tabId: 78,
    frameId: 0,
    type: "image",
    error: "net::ERR_NAME_NOT_RESOLVED",
    url: "https://beyond-limit.early-completion.example/image",
    initiator: "https://early-completion.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  assert.equal(reloads.length, reloadCountBeforeThirdDependency + 2);

  await send({ type: "saveSettings", patch: { learnedDomains: ["frame.example"] } });
  const scriptCountBeforeDependency = scriptExecutions.length;
  await listeners.requestError({
    tabId: 88,
    frameId: 12,
    parentFrameId: 0,
    type: "image",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://api.frame.example/media/preview",
    initiator: "https://frame.example"
  });
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepEqual([...storage.learnedDomains], ["api.frame.example", "frame.example"]);
  assert.equal(scriptExecutions.length, scriptCountBeforeDependency + 1);
  assert.equal(scriptExecutions.at(-1).args[0], "frame.example");
  assert.deepEqual([...scriptExecutions.at(-1).target.frameIds], [0]);
  assert.equal(
    storage.debugLog.some((entry) => entry.event === "iframe-retry-scheduled"),
    true
  );

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  directlyReachableHosts.add("intermittent-media.example");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await listeners.requestError({
      tabId: 91,
      frameId: 4,
      parentFrameId: 0,
      type: "image",
      error: "net::ERR_CONNECTION_RESET",
      url: "https://intermittent-media.example/asset"
    });
  }
  assert.deepEqual([...storage.learnedDomains], []);
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "direct-check" &&
    entry.host === "intermittent-media.example" &&
    entry.reachable === true), true);

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  await listeners.requestError({
    tabId: 92,
    type: "stylesheet",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://static-assets.example/site.css",
    initiator: "https://different-origin.example/"
  });
  assert.deepEqual([...storage.learnedDomains], []);
  await listeners.requestError({
    tabId: 92,
    type: "script",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://application-shell.example/app.js",
    initiator: "https://application-shell.example/"
  });
  assert.deepEqual([...storage.learnedDomains], ["application-shell.example"]);
  await new Promise((resolve) => setTimeout(resolve, 2_100));

  await send({
    type: "saveSettings",
    patch: {
      learnedDomains: [
        "dependency.example",
        "restored.example",
        "www.restored.example"
      ]
    }
  });
  directlyReachableHosts.add("restored.example");
  const notificationsBeforeRecovery = notifications.length;
  const probesBeforeCompletedRoute = directProbeUrls.length;
  await listeners.requestCompleted({
    tabId: 93,
    type: "main_frame",
    url: "https://restored.example/account?private=value#section",
    statusCode: 200,
    fromCache: false
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    [...storage.learnedDomains],
    ["dependency.example", "restored.example", "www.restored.example"]
  );
  assertBadge(lastForTab(badgeTexts, 93), 93, "↗");
  assert.equal(lastForTab(badgeColors, 93)?.color, "#2563eb");
  assert.equal(notifications.length, notificationsBeforeRecovery);
  assert.equal(directProbeUrls.length, probesBeforeCompletedRoute);
  const recoveredProxy = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(
    recoveredProxy("https://restored.example/", "restored.example"),
    "SOCKS5 127.0.0.1:1080"
  );
  assert.equal(
    recoveredProxy("https://dependency.example/", "dependency.example"),
    "SOCKS5 127.0.0.1:1080"
  );
  directlyReachableHosts.delete("restored.example");

  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["dependency.example", "still-routed.example"] }
  });
  const notificationsBeforeFailedRecovery = notifications.length;
  await listeners.requestCompleted({
    tabId: 94,
    type: "main_frame",
    url: "https://still-routed.example/private/path?token=value",
    statusCode: 200,
    fromCache: false
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    [...storage.learnedDomains],
    ["dependency.example", "still-routed.example"]
  );
  assert.equal(notifications.length, notificationsBeforeFailedRecovery);
  assertBadge(lastForTab(badgeTexts, 94), 94, "↗");
  const retainedProxy = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(
    retainedProxy("https://still-routed.example/", "still-routed.example"),
    "SOCKS5 127.0.0.1:1080"
  );

  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  const parallelHosts = ["one.example", "two.example", "three.example", "four.example"];
  parallelHosts.forEach((host) => delayedProbeHosts.add(host));
  maxActiveDirectProbes = 0;
  const parallelStartedAt = Date.now();
  await Promise.all(parallelHosts.map((host, index) => listeners.requestError({
    tabId: 100 + index,
    type: "sub_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: `https://${host}/resource`
  })));
  const parallelElapsedMs = Date.now() - parallelStartedAt;
  assert.equal(maxActiveDirectProbes, 3);
  assert.equal(parallelElapsedMs < 350, true);
  assert.deepEqual([...storage.learnedDomains], [...parallelHosts].sort());

  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["gateway-startup.example"] }
  });
  tabUrls.set(120, "https://gateway-startup.example/");
  const reloadCountBeforeGatewayRecovery = reloads.length;
  await listeners.requestError({
    tabId: 120,
    type: "main_frame",
    error: "net::ERR_PROXY_CONNECTION_FAILED",
    url: "https://gateway-startup.example/"
  });
  assert.equal(storage.lastIssueType, "gateway_recovering");
  assert.equal(storage.lastProxyError, "ERR_PROXY_CONNECTION_FAILED");
  assertBadge(lastForTab(badgeTexts, 120), 120, "?");
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(reloads.length, reloadCountBeforeGatewayRecovery + 1);
  assert.equal(reloads.at(-1).tabId, 120);
  assert.equal(reloads.at(-1).options.bypassCache, true);

  await listeners.requestCompleted({
    tabId: 120,
    type: "main_frame",
    url: "https://gateway-startup.example/",
    statusCode: 200,
    fromCache: false
  });
  assert.equal(storage.lastProxyError, null);
  assert.equal(storage.lastIssueType, null);
  assertBadge(lastForTab(badgeTexts, 120), 120, "↗");

  // A live local gateway can report that the destination is unreachable using
  // the same Chromium error emitted when no SOCKS service is listening. The
  // local health response distinguishes them and prevents pointless reloads.
  gatewayHealthAvailable = true;
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["gateway-startup.example", "gateway-target.example"] }
  });
  tabUrls.set(122, "https://gateway-target.example/");
  const reloadCountBeforeTargetFailure = reloads.length;
  await listeners.requestError({
    tabId: 122,
    type: "main_frame",
    error: "net::ERR_SOCKS_CONNECTION_FAILED",
    url: "https://gateway-target.example/"
  });
  assert.equal(storage.lastIssueType, "route_failed");
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(reloads.length, reloadCountBeforeTargetFailure);

  // An automatically learned WebSocket route gets one direct trial when the
  // healthy gateway cannot reach it. Main-frame 200 is not enough; the same
  // request type that caused learning has to complete directly.
  await chrome.storage.local.set({
    autoRouteOrigins: {
      "auto-socket.example": { requestType: "websocket", learnedAt: Date.now() - 61_000 }
    },
    routeHealth: {
      "auto-socket.example": {
        firstSeenAt: Date.now(), confirmed: false, failures: 0,
        lastFailureAt: 0, lastFailureTab: null, requiredType: "websocket"
      }
    }
  });
  await send({
    type: "saveSettings",
    patch: {
      learnedDomains: ["gateway-startup.example", "gateway-target.example", "auto-socket.example"]
    }
  });
  tabUrls.set(123, "https://auto-socket.example/");
  await listeners.requestError({
    tabId: 123,
    type: "main_frame",
    error: "net::ERR_SOCKS_CONNECTION_FAILED",
    url: "https://auto-socket.example/"
  });
  assert.equal(storage.learnedDomains.includes("auto-socket.example"), false);
  assert.equal(storage.lastIssueType, "direct_recovery");
  await listeners.requestCompleted({
    tabId: 123,
    type: "main_frame",
    url: "https://auto-socket.example/",
    statusCode: 200,
    fromCache: false
  });
  assert.equal(Object.hasOwn(storage.autoRouteOrigins, "auto-socket.example"), true);
  await listeners.requestCompleted({
    tabId: 123,
    type: "websocket",
    url: "wss://auto-socket.example/socket",
    statusCode: 101,
    fromCache: false
  });
  assert.equal(Object.hasOwn(storage.autoRouteOrigins, "auto-socket.example"), false);
  assert.equal(Object.hasOwn(storage.routeHealth, "auto-socket.example"), false);

  // If direct recovery fails, restore the automatic route once and let the
  // cooldown prevent a route-removal/reload loop.
  await chrome.storage.local.set({
    autoRouteOrigins: {
      "auto-restore.example": { requestType: "main_frame", learnedAt: Date.now() - 61_000 }
    },
    routeHealth: {
      "auto-restore.example": {
        firstSeenAt: Date.now(), confirmed: false, failures: 0,
        lastFailureAt: 0, lastFailureTab: null, requiredType: "main_frame"
      }
    }
  });
  await send({
    type: "saveSettings",
    patch: {
      learnedDomains: ["gateway-startup.example", "gateway-target.example", "auto-restore.example"]
    }
  });
  tabUrls.set(124, "https://auto-restore.example/");
  await listeners.requestError({
    tabId: 124,
    type: "main_frame",
    error: "net::ERR_SOCKS_CONNECTION_FAILED",
    url: "https://auto-restore.example/"
  });
  assert.equal(storage.learnedDomains.includes("auto-restore.example"), false);
  await listeners.requestError({
    tabId: 124,
    type: "main_frame",
    error: "net::ERR_CONNECTION_TIMED_OUT",
    url: "https://auto-restore.example/"
  });
  assert.equal(storage.learnedDomains.includes("auto-restore.example"), true);
  await listeners.requestError({
    tabId: 124,
    type: "main_frame",
    error: "net::ERR_SOCKS_CONNECTION_FAILED",
    url: "https://auto-restore.example/"
  });
  assert.equal(storage.learnedDomains.includes("auto-restore.example"), true);
  gatewayHealthAvailable = false;

  tabUrls.set(121, "https://direct-page.example/");
  await listeners.requestCompleted({
    tabId: 121,
    type: "main_frame",
    url: "https://direct-page.example/",
    statusCode: 200,
    fromCache: false
  });
  await listeners.proxyError({ error: "net::ERR_PROXY_CONNECTION_FAILED" });
  assertBadge(lastForTab(badgeTexts, 120), 120, "!");
  assertBadge(lastForTab(badgeTexts, 121), 121, "");
  assert.equal(lastForTab(badgeColors, 121)?.color, "#15803d");
  await listeners.requestCompleted({
    tabId: 120,
    type: "main_frame",
    url: "https://gateway-startup.example/",
    statusCode: 200,
    fromCache: false
  });
  assert.equal(storage.lastProxyError, null);

  const clearedDebugLog = await send({ type: "clearDebugLog" });
  assert.equal(clearedDebugLog.ok, true);
  assert.deepEqual([...storage.debugLog], []);

  // A settings save must not carry the debug log. That log is owned by the
  // batching queue, and rewriting a snapshot of it from the settings path
  // drops or resurrects entries the queue wrote in between.
  storageWrites.length = 0;
  await send({ type: "saveSettings", patch: { enabled: true } });
  assert.equal(
    storageWrites.some((keys) => keys.includes("debugLog")),
    false,
    "saveSettings must not write debugLog"
  );

  // The settings write must cover exactly the persisted fields: no key the
  // caller supplied, and no persisted field silently dropped.
  const expectedPersistedKeys = [
    "schemaVersion", "enabled", "learnedDomains", "ignoredDomains", "autoSiteScope",
    "proxyMode", "proxyType", "proxyHost", "proxyPort", "lastDetectedDomain", "lastDetectedAt",
    "lastProxyError", "lastIssueType", "lastIssueDomain", "lastIssueError",
    "lastIssueAt", "lastGlobalCheck", "lastNotificationStatus",
    "lastNotificationDomain", "lastNotificationAt", "lastNotificationError",
    "proxySetupReminderAt", "proxySetupFailureReminderAt", "proxySetupReminderCount",
    "debugEnabled"
  ].sort();
  storageWrites.length = 0;
  const injected = await send({
    type: "saveSettings",
    patch: {
      enabled: true,
      debugLog: [{ event: "injected-by-caller" }],
      schemaVersion: 99,
      proxyHost: "gateway.example",
      unexpectedField: "injected-by-caller"
    }
  });
  assert.equal(injected.ok, true);
  const settingsWrite = storageWrites.find((keys) => keys.includes("learnedDomains"));
  assert.deepEqual([...settingsWrite].sort(), expectedPersistedKeys);
  assert.equal(storage.schemaVersion, 12);
  assert.equal(storage.proxyHost, "127.0.0.1");
  assert.equal(Object.hasOwn(storage, "unexpectedField"), false);
  assert.deepEqual([...storage.debugLog], []);

  // The popup still reads the log through getState.
  storage.debugLog = [{ at: "2026-01-01T00:00:00.000Z", event: "flush-owned" }];
  const stateWithLog = await send({ type: "getState" });
  assert.deepEqual(
    [...stateWithLog.state.debugLog],
    [{ at: "2026-01-01T00:00:00.000Z", event: "flush-owned" }]
  );
  storage.debugLog = [];

  // The gateway port is fixed by the local service and cannot be overridden.
  const portAttempt = await send({ type: "saveSettings", patch: { proxyPort: 9050 } });
  assert.equal(portAttempt.state.proxyPort, 1080);
  assert.equal(storage.proxyPort, 1080);
  storage.proxyPort = 9050;
  const portAfterStaleValue = await send({ type: "getState" });
  assert.equal(portAfterStaleValue.state.proxyPort, 1080);

  const invalidCustomProxy = await send({
    type: "saveSettings",
    patch: { proxyMode: "custom", proxyHost: "bad host/", proxyPort: 70000 }
  });
  assert.equal(invalidCustomProxy.ok, false);
  assert.match(invalidCustomProxy.error, /proxy|sunucu|port/i);

  const disabled = await send({ type: "saveSettings", patch: { enabled: false } });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.state.enabled, false);
  assert.equal(proxyConfig, null);
  assert.ok(clearCount >= 2);

  const notificationTest = await send({ type: "testNotification" });
  assert.equal(notificationTest.ok, true);
  assert.equal(notificationTest.result.ok, true);
  assert.match(notificationTest.result.warning, /Windows genel bildirimleri/i);
  assert.equal(notifications.at(-1).options.title, "Otomatik Erişim bildirim testi");
  notificationCreateError = "notification backend failed";
  const failedNotificationTest = await send({ type: "testNotification" });
  assert.equal(failedNotificationTest.result.ok, false);
  assert.equal(storage.lastNotificationStatus, "failed");
  assert.match(storage.lastNotificationError, /backend failed/);
  notificationCreateError = null;
  notificationPermission = "denied";
  const deniedNotificationTest = await send({ type: "testNotification" });
  assert.equal(deniedNotificationTest.result.ok, false);
  assert.match(deniedNotificationTest.result.error, /bildirim izni kapalı/i);

  // Globalping checks are bounded per request and overall. The logical clock
  // runs the 25 second budget in a few real milliseconds.
  setClockScale(20);
  try {
    // A create request that never answers is abandoned, not left hanging.
    globalPing.create = "hang";
    scheduledDelays.length = 0;
    const createTimedOut = await send({
      type: "checkGlobalStatus",
      domain: "slow-start.example",
      tabId: 200
    });
    assert.equal(createTimedOut.ok, false);
    assert.equal(createTimedOut.error, getMessage("globalTimedOut"));
    assert.equal(scheduledDelays.some((timer) => timer.delay === 10_000), true);

    // Headers that arrive without a body must not escape the timeout either.
    // The request timer used to be cleared as soon as the response resolved,
    // which left the body read unbounded; without the fix this never returns.
    globalPing.create = "hangBody";
    const bodyTimedOut = await Promise.race([
      send({ type: "checkGlobalStatus", domain: "slow-body.example", tabId: 200 }),
      logicalSleep(40_000).then(() => ({ timedOutInTest: true }))
    ]);
    assert.equal(
      bodyTimedOut.timedOutInTest,
      undefined,
      "the body read was not bounded by the request timeout"
    );
    assert.equal(bodyTimedOut.ok, false);
    assert.equal(bodyTimedOut.error, getMessage("globalTimedOut"));

    // So is a result request that never answers.
    globalPing.create = "ok";
    globalPing.result = "hang";
    const resultTimedOut = await send({
      type: "checkGlobalStatus",
      domain: "slow-result.example",
      tabId: 200
    });
    assert.equal(resultTimedOut.ok, false);
    assert.equal(resultTimedOut.error, getMessage("globalTimedOut"));

    // A measurement that stays in progress with slow responses must stop at the
    // overall deadline. A request started near the deadline gets only what is
    // left of the budget, never a fresh full request timeout.
    globalPing.result = "inProgress";
    globalPing.resultDelayMs = 2_000;
    scheduledDelays.length = 0;
    const startedAt = ScaledDate.now();
    const neverFinished = await send({
      type: "checkGlobalStatus",
      domain: "stuck.example",
      tabId: 200
    });
    assert.equal(neverFinished.ok, false);
    assert.equal(neverFinished.error, getMessage("globalTimedOut"));

    // Anything longer than the poll interval is a request timeout. The poll
    // waits are shorter, and the stand-in's own sleeps are not recorded.
    const requestTimeouts = scheduledDelays.filter((timer) => timer.delay > 600);
    assert.equal(requestTimeouts.length > 2, true, "the check should have polled repeatedly");
    assert.equal(requestTimeouts.every((timer) => timer.delay <= 10_000), true);

    // No request may be granted more than the budget had left when it started.
    // Before this was clamped, a request beginning just under the deadline got a
    // fresh full timeout and carried the whole check well past it.
    const budgetEnd = startedAt + 25_000;
    const overruns = requestTimeouts.filter((timer) => timer.at + timer.delay > budgetEnd + 50);
    assert.deepEqual(overruns, [], "a request was allowed to run past the overall deadline");
    assert.equal(
      requestTimeouts.some((timer) => timer.delay < 10_000),
      true,
      "a request near the deadline must be clamped by the remaining budget"
    );

    // The poll wait is clamped by the same deadline.
    const pollWaits = scheduledDelays.filter((timer) => timer.delay > 0 && timer.delay <= 600);
    assert.equal(pollWaits.every((timer) => timer.at + timer.delay <= budgetEnd + 200), true);

    // A real HTTP measurement can legitimately need more than twenty 600 ms
    // polls. It must finish while the overall budget is still available.
    globalPing.result = "slowFinish";
    globalPing.resultPolls = 0;
    const slowFinish = await send({
      type: "checkGlobalStatus",
      domain: "slow-finish.example",
      tabId: 200
    });
    assert.equal(slowFinish.ok, true);
    assert.equal(globalPing.resultPolls, 21);
  } finally {
    globalPing.create = "ok";
    globalPing.result = "ok";
    globalPing.resultDelayMs = 0;
    globalPing.resultPolls = 0;
    setClockScale(1);
  }

  // A routed page keeps failing on the cross-origin scripts its player needs.
  // A reset there is the same interference that got the page learned, so the
  // dependency has to become a candidate rather than being dropped as a
  // third-party script. Reported from a live log: the main document returned
  // 200 through the gateway while its CDN script reset on every reload.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: ["routed-page.example"], ignoredDomains: [] }
  });
  const resetDependency = {
    tabId: 91,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://static-cdn.example/player/app.js",
    initiator: "https://routed-page.example"
  };
  await listeners.requestError(resetDependency);
  await listeners.requestError(resetDependency);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("static-cdn.example"),
    true,
    "a reset script dependency of a routed page must be learned"
  );
  // The same failure away from a routed page stays ignored: an unrelated
  // third-party script is not evidence of interference.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["routed-page.example"], ignoredDomains: [] }
  });
  const unroutedDependency = {
    tabId: 92,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://tracker-cdn.example/tag.js",
    initiator: "https://ordinary-page.example"
  };
  await listeners.requestError(unroutedDependency);
  await listeners.requestError(unroutedDependency);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("tracker-cdn.example"),
    false,
    "a reset script on an unrouted page must not be learned"
  );

  // Chrome tears the worker down after about thirty seconds without an event,
  // which is shorter than the thirty-second candidate window. While the
  // counters lived only in memory, a target that had already failed once
  // started over after every restart and never reached the main-frame
  // threshold of two, so it was never learned.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const acrossRestart = {
    tabId: 97,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_CONNECTION_RESET",
    url: "https://restart-target.example/"
  };
  await listeners.requestError(acrossRestart);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    storage.learnedDomains.includes("restart-target.example"),
    false,
    "one main-frame reset is below the threshold"
  );
  assert.ok(
    sessionStorage.runtimeState?.detectionCandidates
      ?.some((entry) => entry[0] === "main:restart-target.example"),
    "the candidate has to reach session storage before the worker dies"
  );

  startWorker();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await listeners.requestError(acrossRestart);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("restart-target.example"),
    true,
    "the second reset must count against the candidate restored from session storage"
  );

  // A deadline that passed while the worker was down must not come back. The
  // tab-keyed maps are cleaned by tabs.onRemoved, which wakes the worker, but
  // these are bounded by time alone, so the restore prunes them and writes the
  // smaller snapshot straight back.
  // The worker reads the scaled clock the harness installs, which earlier tests
  // have already advanced past real time, so the fixture has to use it too.
  const sessionNow = Math.round(logicalNow());
  sessionStorage.runtimeState = {
    detectionCandidates: [
      ["main:stale-candidate.example", { count: 1, lastAt: sessionNow - 120_000, error: "ERR_CONNECTION_RESET" }],
      ["main:fresh-candidate.example", { count: 1, lastAt: sessionNow, error: "ERR_CONNECTION_RESET" }]
    ],
    retryCooldowns: [["99:main:stale-cooldown.example", sessionNow - 300_000]],
    tabRecoveryStates: [["98", { mainHost: "expired.example", expiresAt: sessionNow - 1_000, rootReloadPending: false, settledReloads: 0 }]],
    tabMainHosts: [], tabIssues: [[451, "client_filter_blocked"]], tabConnectionResults: [], tabRoutedHosts: []
  };
  startWorker();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const pruned = sessionStorage.runtimeState;
  // The snapshot is built inside the vm realm, so its arrays fail a strict deep
  // comparison against host arrays; spreading copies them back.
  assert.deepEqual(
    [...pruned.detectionCandidates].map((entry) => entry[0]),
    ["main:fresh-candidate.example"],
    "an expired candidate must not survive the restore"
  );
  assert.deepEqual([...pruned.retryCooldowns], [], "an expired cooldown must not survive the restore");
  assert.deepEqual([...pruned.tabRecoveryStates], [], "an expired recovery window must not survive the restore");
  assert.deepEqual([...pruned.tabIssues], [], "the old filter badge must not survive the restore");

  // A TLS-layer handshake failure is one of the signatures the extension exists
  // for, but it was the one retryable error with no entry in the threshold
  // table, so registerDetectionCandidate reported it unsupported: the popup
  // showed the unverified diagnosis and the target was never learned.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const tlsFailure = {
    tabId: 94,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_SSL_PROTOCOL_ERROR",
    url: "https://tls-blocked.example/"
  };
  // One failure is enough on a main frame. Asking for two meant reloading the
  // same blocked page inside the thirty-second candidate window, because this
  // error happens exactly once per navigation; a person who tried again the
  // next day never reached the threshold at all.
  await listeners.requestError(tlsFailure);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("tls-blocked.example"),
    true,
    "a single main-frame TLS failure that also fails the direct probe must be learned"
  );

  // An embedded one still asks for two: a page makes several requests to the
  // same host, so the count climbs there without a second navigation.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const embeddedTls = {
    tabId: 96,
    frameId: 0,
    parentFrameId: -1,
    type: "sub_frame",
    error: "net::ERR_SSL_PROTOCOL_ERROR",
    url: "https://tls-embedded.example/widget"
  };
  await listeners.requestError(embeddedTls);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.learnedDomains.includes("tls-embedded.example"),
    false,
    "one embedded TLS failure is still below its threshold"
  );
  await listeners.requestError(embeddedTls);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("tls-embedded.example"),
    true,
    "a repeated embedded TLS failure must be learned"
  );

  // A synthetic DNS answer can present an unrelated, untrusted certificate.
  // Repeated authority failures may therefore try the selective route, but the
  // gateway and browser must continue to enforce certificate validation.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const authorityFailure = {
    tabId: 95,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_CERT_AUTHORITY_INVALID",
    url: "https://certificate-route.example/"
  };
  await listeners.requestError(authorityFailure);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.learnedDomains.includes("certificate-route.example"),
    false,
    "one certificate-authority failure is below the threshold of two"
  );
  await listeners.requestError(authorityFailure);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("certificate-route.example"),
    true,
    "a repeated authority failure that also fails the direct probe must be learned"
  );

  // Provisional routes. A route is learned from a single DNS failure so a
  // blocked site opens fast, which also means a typo is learned just as
  // eagerly. These assertions cover the guarantees that let such a route be
  // taken back out without endangering a working one.
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Mirrors PROVISIONAL_FAILURE_THRESHOLD in background.js; the assertions
  // below are about the rule, so they are written against the same number.
  const PROVISIONAL_FAILURE_THRESHOLD_FOR_TEST = 3;
  const mainFailure = (tabId, host, error = "net::ERR_NAME_NOT_RESOLVED") => ({
    tabId,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error,
    url: `https://${host}/`
  });

  // An earlier block left the permission denied; the removal notice is part of
  // what is under test here.
  notificationPermission = "granted";
  notificationCreateError = null;
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  await chrome.storage.local.set({ routeHealth: {}, autoRouteOrigins: {} });

  // A newly learned route is provisional, and www shares the apex record.
  await listeners.requestError(mainFailure(101, "typo-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(storage.learnedDomains.includes("typo-target.example"), true);
  assert.equal(storage.learnedDomains.includes("www.typo-target.example"), true);
  assert.deepEqual(
    Object.keys(storage.routeHealth),
    ["typo-target.example"],
    "www and the apex must share one health record"
  );
  assert.equal(storage.routeHealth["typo-target.example"].confirmed, false);

  // A local gateway failure says nothing about the target.
  await chrome.storage.local.set({ lastProxyError: "net::ERR_PROXY_CONNECTION_FAILED" });
  await listeners.requestError(mainFailure(102, "typo-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.routeHealth["typo-target.example"].failures,
    0,
    "a sick gateway must not count against the route"
  );
  await chrome.storage.local.set({ lastProxyError: null });

  // Two failures on the same tab inside the grace window are the extension
  // reloading that navigation, not two separate ones.
  await listeners.requestError(mainFailure(103, "typo-target.example"));
  await listeners.requestError(mainFailure(103, "typo-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.routeHealth["typo-target.example"].failures,
    1,
    "an automatic reload must count as the same failure"
  );

  // Three separate navigations reach the threshold, but the observation window
  // has not elapsed, so the route stays.
  await listeners.requestError(mainFailure(104, "typo-target.example"));
  await listeners.requestError(mainFailure(105, "typo-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.routeHealth["typo-target.example"]?.failures,
    3,
    "three separate navigations must be counted, and none of them may prune yet"
  );
  assert.equal(
    storage.learnedDomains.includes("typo-target.example"),
    true,
    "a bad afternoon must not delete a route on the same day"
  );

  // Past the window the next counted failure removes it, and says why.
  const notificationsBefore = notifications.length;
  advanceClock(DAY_MS + 60_000);
  await listeners.requestError(mainFailure(106, "typo-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(storage.learnedDomains.includes("typo-target.example"), false);
  assert.equal(storage.learnedDomains.includes("www.typo-target.example"), false);
  assert.equal(
    Object.hasOwn(storage.routeHealth, "typo-target.example"),
    false,
    "the record goes with the route so a later visit can learn it again"
  );
  assert.equal(notifications.length, notificationsBefore + 1);
  assert.equal(notifications.at(-1).options.title, getMessage("unverifiedRemovedTitle"));
  // Two stored entries went, but it is one site, so the notice names it.
  assert.match(notifications.at(-1).options.message, /typo-target.example/);
  assert.equal(notifications.at(-1).options.message, getMessage("unverifiedRemovedOne", "typo-target.example"));

  // A route that once loaded through the gateway is confirmed and is never
  // pruned, however long it misbehaves afterwards.
  await listeners.requestError(mainFailure(110, "real-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(storage.learnedDomains.includes("real-target.example"), true);
  await listeners.requestCompleted({
    tabId: 110,
    type: "main_frame",
    url: "https://real-target.example/",
    statusCode: 200,
    fromCache: false
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(storage.routeHealth["real-target.example"].confirmed, true);

  for (const tabId of [111, 112, 113]) {
    await listeners.requestError(mainFailure(tabId, "real-target.example"));
  }
  advanceClock(DAY_MS + 60_000);
  await listeners.requestError(mainFailure(114, "real-target.example"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("real-target.example"),
    true,
    "a confirmed route must survive any number of later failures"
  );
  assert.equal(storage.routeHealth["real-target.example"].failures, 0);

  // The counter refuses to increment a confirmed record, so the confirmed check
  // inside the prune filter is never reached by the path above. A record forced
  // past every other condition isolates it.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["veteran.example"], ignoredDomains: [] }
  });
  await chrome.storage.local.set({
    routeHealth: {
      "veteran.example": {
        firstSeenAt: Math.round(logicalNow()) - 3 * DAY_MS,
        confirmed: true,
        failures: 9,
        lastFailureAt: 0,
        lastFailureTab: null
      }
    }
  });
  await listeners.startup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("veteran.example"),
    true,
    "a confirmed route must never be pruned, whatever its counters say"
  );
  assert.equal(Object.hasOwn(storage.routeHealth, "veteran.example"), true);

  // A success in another tab and a prune can overlap. The prune used to read the
  // records outside the queue, so it could take its decision while a
  // confirmation was still between its own read and its write, and then delete
  // the route that confirmation had just validated. Both run on the health
  // queue now, so the one that started first is the one the other observes.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["contested.example"], ignoredDomains: [] }
  });
  await chrome.storage.local.set({
    routeHealth: {
      "contested.example": {
        firstSeenAt: Math.round(logicalNow()) - 3 * DAY_MS,
        confirmed: false,
        failures: PROVISIONAL_FAILURE_THRESHOLD_FOR_TEST,
        lastFailureAt: 0,
        lastFailureTab: null
      }
    }
  });
  // The prune starts while the confirmation is mid-flight, between its read of
  // the records and its write of them.
  let contestedPrune = null;
  onRouteHealthRead = () => { contestedPrune = workerGlobal.pruneUnverifiedRoutes(); };
  await listeners.requestCompleted({
    tabId: 130,
    type: "main_frame",
    url: "https://contested.example/",
    statusCode: 200,
    fromCache: false
  });
  onRouteHealthRead = null;
  // Waiting on a timer instead would pass on a slow runner simply because the
  // prune had not got as far as deleting anything yet.
  assert.ok(contestedPrune, "the prune must have started from inside the record read");
  // Asserting on what the prune itself returned, rather than on storage after a
  // timer, is what makes the wait load-bearing: a test that did not await it
  // would pass on a fast machine and fail on a slow one.
  assert.deepEqual(
    [...await contestedPrune],
    [],
    "the prune must report removing nothing once the route is confirmed"
  );
  assert.equal(
    storage.learnedDomains.includes("contested.example"),
    true,
    "a route confirmed while a prune is deciding must not be removed by it"
  );
  assert.equal(
    storage.routeHealth["contested.example"]?.confirmed,
    true,
    "the confirmation must survive as well, not just the route"
  );

  // A target learned while a prune is running must not be dropped by it. The
  // prune wrote back a learned list it had read before that target existed.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["doomed-one.example"], ignoredDomains: [] }
  });
  await chrome.storage.local.set({
    routeHealth: {
      "doomed-one.example": {
        firstSeenAt: Math.round(logicalNow()) - 3 * DAY_MS,
        confirmed: false,
        failures: PROVISIONAL_FAILURE_THRESHOLD_FOR_TEST,
        lastFailureAt: 0,
        lastFailureTab: null
      }
    }
  });
  let newcomerSaved = null;
  onRouteHealthRead = () => {
    // Lands between the prune reading the learned list and writing it back.
    newcomerSaved = send({
      type: "saveSettings",
      patch: { learnedDomains: ["doomed-one.example", "newcomer.example"] }
    });
  };
  const snapshotPrune = workerGlobal.pruneUnverifiedRoutes();
  assert.deepEqual(
    [...await snapshotPrune],
    ["doomed-one.example"],
    "the prune must report exactly the unverified route it removed"
  );
  onRouteHealthRead = null;
  assert.ok(newcomerSaved, "the concurrent save must have started from inside the read");
  await newcomerSaved;
  assert.equal(
    storage.learnedDomains.includes("doomed-one.example"),
    false,
    "the unverified route is still the one being removed"
  );
  assert.equal(
    storage.learnedDomains.includes("newcomer.example"),
    true,
    "a target learned while the prune ran must survive it"
  );

  // A success that arrives before the health record exists must not be lost.
  // The route reaches the settings first and markRouteProvisional follows, so
  // confirmRoute can find nothing to update.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["early-success.example"], ignoredDomains: [] }
  });
  await chrome.storage.local.set({
    routeHealth: {},
    autoRouteOrigins: {
      "early-success.example": { requestType: "main_frame", learnedAt: Date.now() }
    }
  });
  await listeners.requestCompleted({
    tabId: 131,
    type: "main_frame",
    url: "https://early-success.example/",
    statusCode: 200,
    fromCache: false
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    storage.routeHealth["early-success.example"]?.confirmed,
    true,
    "a success with no record yet must still confirm the route"
  );

  // Below the threshold the window elapsing is not enough on its own: three
  // separate navigations have to have failed, not one bad day.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: ["shy.example"], ignoredDomains: [] }
  });
  await chrome.storage.local.set({
    routeHealth: {
      "shy.example": {
        firstSeenAt: Math.round(logicalNow()) - 3 * DAY_MS,
        confirmed: false,
        failures: PROVISIONAL_FAILURE_THRESHOLD_FOR_TEST - 1,
        lastFailureAt: 0,
        lastFailureTab: null
      }
    }
  });
  await listeners.startup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("shy.example"),
    true,
    "two failures must not be enough however old the record is"
  );

  // A TLS failure can be a transient service event. A direct origin that still
  // answers must not be routed automatically.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  directlyReachableHosts.add("tls-but-reachable.example");
  await listeners.requestError({
    tabId: 140,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_SSL_PROTOCOL_ERROR",
    url: "https://tls-but-reachable.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("tls-but-reachable.example"),
    false,
    "a reachable origin must veto automatic routing after a TLS failure"
  );
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) =>
    entry.event === "direct-check" &&
    entry.host === "tls-but-reachable.example" &&
    entry.reachable === true), true, "the reachable direct result must be recorded");
  directlyReachableHosts.delete("tls-but-reachable.example");

  // ERR_FAILED is still never learned on a main frame, but it no longer passes
  // in silence: the page failed, and the popup now says what it saw.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  await listeners.requestError({
    tabId: 141,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_FAILED",
    url: "https://generic-failure.example/page"
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("generic-failure.example"),
    false,
    "a generic failure must still never be learned automatically"
  );
  assert.equal(storage.lastIssueType, "generic_failure");
  assert.equal(storage.lastIssueDomain, "generic-failure.example");
  assert.equal(storage.lastIssueError, "ERR_FAILED");

  // An ignored target stays quiet: the person already said they do not want it.
  await send({
    type: "saveSettings",
    patch: { learnedDomains: [], ignoredDomains: ["quiet-failure.example"] }
  });
  await chrome.storage.local.set({ lastIssueType: null, lastIssueDomain: null });
  await listeners.requestError({
    tabId: 142,
    frameId: 0,
    parentFrameId: -1,
    type: "main_frame",
    error: "net::ERR_FAILED",
    url: "https://quiet-failure.example/"
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(storage.lastIssueType, null, "an ignored target must not raise a diagnosis");

  // A main document that returned 200 followed by transient protocol failures
  // must stay direct when its sanitized origin still answers.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  directlyReachableHosts.add("quic-broken.example");
  await listeners.requestCompleted({
    tabId: 150,
    type: "main_frame",
    url: "https://quic-broken.example/",
    statusCode: 200,
    fromCache: false
  });
  await listeners.requestError({
    tabId: 150,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_QUIC_PROTOCOL_ERROR",
    url: "https://quic-broken.example/app.js",
    initiator: "https://quic-broken.example"
  });
  await listeners.requestError({
    tabId: 150,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_QUIC_PROTOCOL_ERROR",
    url: "https://quic-broken.example/app.js",
    initiator: "https://quic-broken.example"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("quic-broken.example"),
    false,
    "reachable origins must not be routed for transient protocol failures"
  );
  directlyReachableHosts.delete("quic-broken.example");

  // An unreachable origin with repeated HTTP/2 failures can still be learned.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  await listeners.requestError({
    tabId: 151,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_HTTP2_PROTOCOL_ERROR",
    url: "https://h2-broken.example/bundle.js",
    initiator: "https://h2-broken.example"
  });
  await listeners.requestError({
    tabId: 151,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_HTTP2_PROTOCOL_ERROR",
    url: "https://h2-broken.example/bundle.js",
    initiator: "https://h2-broken.example"
  });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(storage.learnedDomains.includes("h2-broken.example"), true);

  // A page's own script dying with the catch-all is no longer ignored either,
  // but it still needs the embedded threshold.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const ownScript = {
    tabId: 152,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_FAILED",
    url: "https://own-script.example/main.js",
    initiator: "https://own-script.example"
  };
  await listeners.requestError(ownScript);
  await listeners.requestError(ownScript);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("own-script.example"),
    true,
    "a repeated same-origin script failure must be learned"
  );

  // A third party's script is still left alone: that is the ambiguous case the
  // refusal was written for.
  await send({
    type: "saveSettings",
    patch: { enabled: true, learnedDomains: [], ignoredDomains: [] }
  });
  const thirdParty = {
    tabId: 153,
    frameId: 0,
    parentFrameId: -1,
    type: "script",
    error: "net::ERR_FAILED",
    url: "https://third-party-cdn.example/tag.js",
    initiator: "https://ordinary-page.example"
  };
  await listeners.requestError(thirdParty);
  await listeners.requestError(thirdParty);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    storage.learnedDomains.includes("third-party-cdn.example"),
    false,
    "a cross-origin script failing with the catch-all must stay ignored"
  );

  // And media, which is where the catch-all is noisiest, is untouched. Fired
  // twice on purpose: once would clear the threshold on its own, so a single
  // call would pass even if media were let through.
  const noisyMedia = {
    tabId: 154,
    frameId: 0,
    parentFrameId: -1,
    type: "media",
    error: "net::ERR_FAILED",
    url: "https://noisy-media.example/clip.mp4",
    initiator: "https://ordinary-page.example"
  };
  await listeners.requestError(noisyMedia);
  await listeners.requestError(noisyMedia);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  assert.equal(
    storage.learnedDomains.includes("noisy-media.example"),
    false,
    "media must stay out of the catch-all exception however often it fails"
  );

  // Regression: an origin fetch answering does not prove that Chrome's real
  // navigation works. Two failed navigations must recover automatically.
  gatewayHealthAvailable = true;
  for (const [index, error] of [
    "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_TIMED_OUT",
    "ERR_SSL_PROTOCOL_ERROR", "ERR_QUIC_PROTOCOL_ERROR", "ERR_HTTP2_PROTOCOL_ERROR"
  ].entries()) {
    const host = `navigation-recovery-${index}.example`;
    const tabId = 300 + index;
    const request = { tabId, type: "main_frame", error: `net::${error}`, url: `https://${host}/page` };
    directlyReachableHosts.add(host);
    await send({ type: "saveSettings", patch: { enabled: true, learnedDomains: [], ignoredDomains: [] } });
    await listeners.requestError(request);
    assert.equal(storage.learnedDomains.includes(host), false, `${error}: one reachable-probe failure remains direct`);
    const reloadCount = reloads.length;
    await listeners.requestError(request);
    assert.equal(storage.learnedDomains.includes(host), true, `${error}: repeated navigation failure overrides probe`);
    const pac = evaluatePac(proxyConfig.pacScript.data);
    assert.match(pac(`https://${host}/page`, host), /SOCKS5/);
    assert.equal(pac(`https://child.${host}/`, `child.${host}`), "DIRECT", "recovery does not wildcard the hostname");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(reloads.length, reloadCount + 1, "learning triggers one automatic main-page retry");
    // In-flight errors from the failed navigation must not remove the newly
    // learned route or start another immediate reload loop.
    await listeners.requestError(request);
    await listeners.requestError(request);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(storage.learnedDomains.includes(host), true);
    assert.equal(reloads.length, reloadCount + 1, "recovery reload is bounded");
    await listeners.requestCompleted({ ...request, statusCode: 200, fromCache: false });
    directlyReachableHosts.delete(host);
  }
  await waitForDebugFlush();
  assert.equal(storage.debugLog.some((entry) => entry.event === "navigation-failure-overrides-probe"), true);

  const racingHost = "navigation-probe-race.example";
  directlyReachableHosts.add(racingHost);
  delayedProbeHosts.add(racingHost);
  await send({ type: "saveSettings", patch: { enabled: true, learnedDomains: [], ignoredDomains: [] } });
  const racingRequest = { tabId: 315, type: "main_frame", error: "net::ERR_CONNECTION_RESET", url: `https://${racingHost}/` };
  await listeners.requestError(racingRequest);
  const pendingProbe = listeners.requestError(racingRequest);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await listeners.requestCompleted({ ...racingRequest, statusCode: 200, fromCache: false });
  await pendingProbe;
  assert.equal(storage.learnedDomains.includes(racingHost), false, "real completion invalidates an in-flight failure probe");
  directlyReachableHosts.delete(racingHost);
  delayedProbeHosts.delete(racingHost);

  for (const mode of ["disabled", "ignored", "unconfigured"]) {
    const host = `navigation-${mode}.example`;
    directlyReachableHosts.add(host);
    await send({ type: "saveSettings", patch: {
      enabled: mode !== "disabled", proxyMode: mode === "unconfigured" ? "unset" : "local",
      learnedDomains: [], ignoredDomains: mode === "ignored" ? [host] : []
    } });
    const request = { tabId: 320, type: "main_frame", error: "net::ERR_CONNECTION_RESET", url: `https://${host}/` };
    await listeners.requestError(request);
    await listeners.requestError(request);
    assert.equal(storage.learnedDomains.includes(host), false, `${mode} must prevent automatic recovery`);
    directlyReachableHosts.delete(host);
  }

  // A routed dependency issue is scoped to its tab, hostname and request type.
  await send({type:"saveSettings",patch:{enabled:true,proxyMode:"custom",proxyType:"socks5",proxyHost:"proxy.example",proxyPort:1080,learnedDomains:[]}});
  tabUrls.set(400,"https://app-diagnostics.example/");
  await listeners.beforeRequest({tabId:400,type:"main_frame",url:tabUrls.get(400)});
  await listeners.requestError({tabId:400,type:"main_frame",url:tabUrls.get(400),error:"net::ERR_NAME_NOT_RESOLVED"});
  await new Promise(resolve=>setTimeout(resolve,350));
  const dependency={tabId:400,frameId:0,type:"xmlhttprequest",url:"https://api.app-diagnostics.example/private?credential=fixture",initiator:tabUrls.get(400)};
  await listeners.beforeRequest({...dependency,requestId:"old-direct-request"});
  await listeners.requestError({...dependency,requestId:"discover-dependency",error:"net::ERR_NAME_NOT_RESOLVED"});
  await listeners.requestError({...dependency,requestId:"old-direct-request",error:"net::ERR_NAME_NOT_RESOLVED"});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue,null,"pre-route request failure must not blame new proxy route");
  await listeners.beforeRequest({...dependency,requestId:"real-routed-request"});
  await listeners.requestError({...dependency,requestId:"real-routed-request",error:"net::ERR_NAME_NOT_RESOLVED"});
  let scoped=(await send({type:"getState",tabId:400})).state.tabIssue;
  assert.equal(scoped.domain,"api.app-diagnostics.example");
  assert.equal(scoped.requestType,"xmlhttprequest");
  assert.equal((await send({type:"getState",tabId:401})).state.tabIssue,null,"another tab cannot inherit dependency warning");
  await listeners.requestCompleted({tabId:400,type:"main_frame",url:tabUrls.get(400),statusCode:200});
  assertBadge(lastForTab(badgeTexts,400),400,"?");
  const socket={...dependency,type:"websocket",url:"wss://api.app-diagnostics.example/stream",requestId:"socket-issue"};
  await listeners.beforeRequest(socket);
  await listeners.requestError({...socket,error:"net::ERR_FAILED"});
  await listeners.requestCompleted({...dependency,statusCode:200});
  scoped=(await send({type:"getState",tabId:400})).state.tabIssue;
  assert.equal(scoped.requestType,"websocket","XHR success must not clear WebSocket failure");
  await send({type:"saveSettings",patch:{enabled:false}});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue,null,"disabled routing has no active dependency warning");
  assertBadge(lastForTab(badgeTexts,400),400,"×");
  await send({type:"saveSettings",patch:{enabled:true}});
  await listeners.requestCompleted({...socket,tabId:401,statusCode:101});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue.requestType,"websocket","another tab's success cannot clear this tab's failure");
  await listeners.requestCompleted({...socket,statusCode:200});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue.requestType,"websocket","non-upgrade response is not WebSocket success");
  await new Promise(resolve=>setTimeout(resolve,850));
  startWorker();
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue.requestType,"websocket","pending issue survives worker restart");
  await listeners.requestCompleted({...socket,statusCode:101});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue,null);
  assertBadge(lastForTab(badgeTexts,400),400,"↗");
  await listeners.beforeRequest({...dependency,requestId:"completion-race"});
  const pendingFailure=listeners.requestError({...dependency,requestId:"completion-race",error:"net::ERR_NAME_NOT_RESOLVED"});
  await listeners.requestCompleted({...dependency,statusCode:200});
  await pendingFailure;
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue,null,"late failure processing cannot overwrite a newer success");
  await listeners.beforeRequest({...dependency,requestId:"old-page-request"});
  await listeners.beforeRequest({tabId:400,type:"main_frame",url:"https://ordinary-navigation.example/"});
  await listeners.requestError({...dependency,requestId:"old-page-request",error:"net::ERR_NAME_NOT_RESOLVED"});
  assert.equal((await send({type:"getState",tabId:400})).state.tabIssue,null,"old navigation cannot mark the new page as broken");
  assert.equal(storage.learnedDomains.includes("ordinary-navigation.example"),false);
  tabUrls.set(402,"https://completed-warning.example/");
  await listeners.beforeRequest({tabId:402,type:"main_frame",url:tabUrls.get(402)});
  await workerGlobal.setIssueBadge(true,"slow_loading",402);
  Object.assign(storage,{lastIssueType:"slow_loading",lastIssueDomain:"completed-warning.example",lastIssueAt:new Date().toISOString()});
  tabStatuses.set(402,"complete");
  assert.equal((await send({type:"getState",tabId:402})).state.lastIssueType,null,"opening popup repairs an old slow warning on an already completed tab");
  assertBadge(lastForTab(badgeTexts,402),402,"");

  // An unreachable custom proxy must not be diagnosed as a failed destination
  // or trigger a direct trial. Unknown SOCKS target health remains unknown.
  await send({type:"saveSettings",patch:{enabled:true,proxyMode:"custom",proxyType:"socks5",proxyHost:"proxy.example",proxyPort:1082,learnedDomains:["proxy-offline.example"]}});
  tabUrls.set(410,"https://proxy-offline.example/");
  const beforeProxyFailureReloads=reloads.length;
  await listeners.requestError({tabId:410,type:"main_frame",url:tabUrls.get(410),error:"net::ERR_PROXY_CONNECTION_FAILED"});
  assert.equal(storage.lastIssueType,"gateway_unavailable");
  assert.ok(storage.learnedDomains.includes("proxy-offline.example"));
  await new Promise(resolve=>setTimeout(resolve,950));
  assert.equal(reloads.length,beforeProxyFailureReloads,"offline custom proxy must not trigger futile direct navigation or startup retries");
  assert.equal(await workerGlobal.selectedProxyAvailable({proxyMode:"custom"}),null,"configured custom proxy health is unknown");

  // A known client outage must not teach a site, even if Chrome reports DNS.
  const outage = { tabId: 411, type: "main_frame", url: "https://outage.example/path" };
  const outageReloads = reloads.length;
  const outageProbes = directProbeUrls.length;
  workerNavigator["onLine"] = false;
  await listeners.requestError({ ...outage, error: "net::ERR_NAME_NOT_RESOLVED" });
  workerNavigator["onLine"] = true;
  await listeners.requestError({ ...outage, error: "net::ERR_INTERNET_DISCONNECTED" });
  assert.equal(storage.learnedDomains.includes("outage.example"), false);
  assert.equal(reloads.length, outageReloads);
  assert.equal(directProbeUrls.length, outageProbes);

  // A LAN may report online before the internet connection becomes available.
  // A DNS failure during that period must not add a route or retry the tab.
  const startup = { tabId: 415, type: "main_frame", url: "https://startup.example/private?q=hidden" };
  await send({ type: "saveSettings", patch: { learnedDomains: [] } });
  const startupReloads = reloads.length;
  unreachableThroughLearningProxy.add("startup.example");
  try {
    await listeners.requestError({ ...startup, error: "net::ERR_NAME_NOT_RESOLVED" });
    assert.deepEqual([...storage.learnedDomains], []);
    assert.equal(reloads.length, startupReloads);
    assert.equal(proxyConfig, null, "the failed confirmation removes the temporary proxy setting");
    assert.deepEqual(learningProxyProbes.at(-1), {
      url: "https://startup.example/", cache: "no-store", credentials: "omit"
    });
  } finally {
    unreachableThroughLearningProxy.delete("startup.example");
  }
  await listeners.requestError({ ...startup, error: "net::ERR_NAME_NOT_RESOLVED" });
  assert.ok(storage.learnedDomains.includes("startup.example"), "a reachable proxy still confirms a cold-start route");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(reloads.length, startupReloads + 1, "only the verified route retries the navigation");

  const changedDuringCheck = { ...startup, url: "https://settings-change.example/" };
  let enterProxyProbe;
  const enteredProxyProbe = new Promise(resolve => { enterProxyProbe = resolve; });
  let finishProxyProbe;
  const pendingProxyProbe = new Promise(resolve => { finishProxyProbe = resolve; });
  learningProxyHook = async () => { enterProxyProbe(); await pendingProxyProbe; };
  try {
    const pendingLearning = listeners.requestError({ ...changedDuringCheck, error: "net::ERR_NAME_NOT_RESOLVED" });
    await enteredProxyProbe;
    await send({ type: "saveSettings", patch: { enabled: false } });
    finishProxyProbe();
    await pendingLearning;
    assert.equal(storage.learnedDomains.includes("settings-change.example"), false);
    assert.equal(proxyConfig, null, "a late response cannot restore routes after the user disables the extension");
  } finally {
    learningProxyHook = null;
    finishProxyProbe();
    await send({ type: "saveSettings", patch: { enabled: true } });
  }

  const manualOrigin = "https://app.manual-check.example/";
  const manualPatch = { addRoute: "*.manual-check.example" };
  const manualMessage = {
    type: "saveSettings", patch: manualPatch, routeProbeUrl: manualOrigin + "account?token=fixture"
  };
  const manualProbes = learningProxyProbes.length;
  const manualReloads = reloads.length;
  const existingRoutes = [...storage.learnedDomains];
  learningProxyHook = (_host, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("proxy probe timed out")), { once: true });
  });
  try {
    const failed = await send(manualMessage);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, getMessage("manualRouteProxyFailed"));
    assert.deepEqual([...storage.learnedDomains], existingRoutes);
    const pac = evaluatePac(proxyConfig.pacScript.data);
    assert.equal(pac(manualOrigin, "app.manual-check.example"), "DIRECT");
    assert.equal(pac("https://startup.example/", "startup.example"), "SOCKS5 proxy.example:1082; DIRECT");
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(reloads.length, manualReloads);
    assert.deepEqual(learningProxyProbes.slice(manualProbes), [
      { url: manualOrigin, cache: "no-store", credentials: "omit" }
    ]);
  } finally {
    learningProxyHook = null;
  }
  workerNavigator["onLine"] = false;
  try {
    assert.equal((await send(manualMessage)).error, getMessage("manualRouteOffline"));
    assert.equal(learningProxyProbes.length, manualProbes + 1);
    assert.deepEqual([...storage.learnedDomains], existingRoutes);
  } finally {
    workerNavigator["onLine"] = true;
  }
  assert.equal((await send(manualMessage)).ok, true);
  assert.ok(storage.learnedDomains.includes(manualPatch.addRoute));
  assert.equal(learningProxyProbes.length, manualProbes + 2, "only an explicit retry starts another check");
  assert.equal(reloads.length, manualReloads);

  // A hotspot can be online locally while the proxy on another machine is
  // unreachable. Keep the route until the exact hostname answers directly.
  const hotspot = { tabId: 412, type: "main_frame", url: "https://hotspot.example/path?fixture=private" };
  tabUrls.set(hotspot.tabId, hotspot.url);
  await send({type:"saveSettings",patch:{learnedDomains:["hotspot.example","www.hotspot.example","manual-hotspot.example"]}});
  await workerGlobal.markAutoRouteOrigin("hotspot.example", "main_frame", logicalNow());
  await send({type:"reapply"});
  const outagePac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(outagePac(hotspot.url, "hotspot.example"), "SOCKS5 proxy.example:1082; DIRECT");
  assert.equal(outagePac("http://www.hotspot.example/", "www.hotspot.example"), "SOCKS5 proxy.example:1082; DIRECT");
  assert.equal(outagePac("wss://hotspot.example/", "hotspot.example"), "SOCKS5 proxy.example:1082");
  assert.equal(outagePac("https://manual-hotspot.example/", "manual-hotspot.example"), "SOCKS5 proxy.example:1082");
  assert.equal(outagePac("https://ordinary.example/", "ordinary.example"), "DIRECT");
  const hotspotReloads = reloads.length;
  const hotspotProbes = directProbeUrls.length;
  directProbeStatuses.set("hotspot.example", 301);
  setClockScale(100);
  try {
    await listeners.requestError({ ...hotspot, error: "net::ERR_PROXY_CONNECTION_FAILED" });
    assert.equal(reloads.length, hotspotReloads, "no reload while both paths fail");
    assert.ok(storage.learnedDomains.includes("hotspot.example"));
    assert.equal(evaluatePac(proxyConfig.pacScript.data)(hotspot.url, "hotspot.example"), "SOCKS5 proxy.example:1082; DIRECT");
    directlyReachableHosts.add("hotspot.example");
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.deepEqual(directProbeUrls.slice(hotspotProbes), Array(3).fill("https://hotspot.example/"));
    assert.deepEqual([...storage.learnedDomains], ["manual-hotspot.example","www.hotspot.example"]);
    assert.equal(reloads.length, hotspotReloads + 1, "the failed tab retries once after verified direct recovery");
    assert.equal(reloads.at(-1).tabId, hotspot.tabId);
  } finally {
    directProbeStatuses.delete("hotspot.example");
    directlyReachableHosts.delete("hotspot.example");
    setClockScale(1);
  }

  const dropped = { tabId: 413, type: "main_frame", url: "https://reconnected.example/" };
  tabUrls.set(dropped.tabId, dropped.url);
  await send({type:"saveSettings",patch:{learnedDomains:["reconnected.example"]}});
  await workerGlobal.markAutoRouteOrigin("reconnected.example", "main_frame", logicalNow());
  const droppedProbes = directProbeUrls.length;
  const droppedReloads = reloads.length;
  setClockScale(80);
  try {
    workerNavigator["onLine"] = false;
    await listeners.requestError({ ...dropped, error: "net::ERR_INTERNET_DISCONNECTED" });
    assert.equal(directProbeUrls.length, droppedProbes, "do not probe a known offline network");
    workerNavigator["onLine"] = true;
    directlyReachableHosts.add("reconnected.example");
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.deepEqual(directProbeUrls.slice(droppedProbes), Array(2).fill(dropped.url));
    assert.deepEqual([...storage.learnedDomains], []);
    assert.equal(reloads.length, droppedReloads + 1);
  } finally {
    workerNavigator["onLine"] = true;
    directlyReachableHosts.delete("reconnected.example");
    setClockScale(1);
  }

  // First-navigation DNS failure already proves that direct resolution failed:
  // no duplicate origin request or fixed post-PAC delay is necessary.
  await send({type:"saveSettings",patch:{enabled:true,proxyMode:"custom",proxyHost:"proxy.example",proxyPort:1082,learnedDomains:[]}});
  const dnsProbesBefore=directProbeUrls.length;
  const dnsStart=Date.now();
  await listeners.requestError({tabId:420,type:"main_frame",url:"https://fast-dns.example/private?q=hidden",error:"net::ERR_NAME_NOT_RESOLVED"});
  assert.equal(directProbeUrls.length,dnsProbesBefore,"definitive navigation DNS error must not run a redundant fetch");
  assert.ok(storage.learnedDomains.includes("fast-dns.example"));
  console.log(`Controlled DNS learning overhead: ${Date.now()-dnsStart}ms; duplicate probes=0`);
  await new Promise(resolve=>setTimeout(resolve,50));

  const agedAt=()=>Math.round(logicalNow())-16*60_000;
  const completed=(host)=>({tabId:421,type:"main_frame",url:`https://${host}/private?q=secret#fragment`,statusCode:200,fromCache:false});
  await send({type:"saveSettings",patch:{learnedDomains:["smart-direct.example","www.smart-direct.example","other-route.example","manual-direct.example"]}});
  await workerGlobal.markAutoRouteOrigin("smart-direct.example","main_frame",agedAt());
  directlyReachableHosts.add("smart-direct.example");
  let directChecksSeen=0;
  directProbeHook=async (url,options)=>{
    directChecksSeen++;
    assert.equal(url,"https://smart-direct.example/");
    assert.equal(options.credentials,"omit");
    assert.equal(options.redirect,"manual");
    const pac=evaluatePac(proxyConfig.pacScript.data);
    assert.equal(pac(url,"smart-direct.example"),"DIRECT","health response must be genuinely direct");
    assert.equal(pac("https://other-route.example/","other-route.example"),"SOCKS5 proxy.example:1082","other learned routes must not change");
    assert.equal(pac("https://ordinary.example/","ordinary.example"),"DIRECT");
  };
  const duplicateResults=await Promise.all(Array.from({length:5},()=>workerGlobal.maybeRecheckAutomaticDirectRoute(completed("smart-direct.example"))));
  assert.equal(duplicateResults.filter(Boolean).length,1);
  assert.equal(directChecksSeen,2,"parallel tabs coalesce into two bounded direct checks");
  assert.equal(storage.learnedDomains.includes("smart-direct.example"),false);
  assert.ok(storage.learnedDomains.includes("www.smart-direct.example"),"unchecked aliases stay routed");
  assert.ok(storage.learnedDomains.includes("manual-direct.example"));
  directProbeHook=null;
  const countBeforeManual=directProbeUrls.length;
  directlyReachableHosts.add("manual-direct.example");
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("manual-direct.example")),false);
  assert.equal(directProbeUrls.length,countBeforeManual,"manual routes must not be probed or removed");

  for(const host of ["still-blocked.example","http-denied.example","expired-lease.example","manual-race.example","socket-only.example"]) {
    await send({type:"saveSettings",patch:{learnedDomains:[...storage.learnedDomains,host]}});
    await workerGlobal.markAutoRouteOrigin(host,host==="socket-only.example"?"websocket":"main_frame",agedAt());
  }
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("still-blocked.example")),false);
  assert.ok(storage.learnedDomains.includes("still-blocked.example"));
  assert.equal(evaluatePac(proxyConfig.pacScript.data)("https://still-blocked.example/","still-blocked.example"),"SOCKS5 proxy.example:1082; DIRECT");
  const failedCount=directProbeUrls.length;
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("still-blocked.example")),false);
  assert.equal(directProbeUrls.length,failedCount,"failed checks back off for the persisted interval");
  directlyReachableHosts.add("http-denied.example");directProbeStatuses.set("http-denied.example",403);
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("http-denied.example")),false);
  assert.ok(storage.learnedDomains.includes("http-denied.example"),"a filter/auth/error response is not recovery proof");
  directlyReachableHosts.add("socket-only.example");
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("socket-only.example")),false);
  assert.ok(storage.learnedDomains.includes("socket-only.example"),"HTTP success must not remove a WebSocket-specific route");
  directlyReachableHosts.add("expired-lease.example");
  directProbeHook=async()=>{
    const oldPac=evaluatePac(proxyConfig.pacScript.data);
    advanceClock(4_000);
    assert.equal(oldPac("https://expired-lease.example/","expired-lease.example"),"SOCKS5 proxy.example:1082; DIRECT","installed PAC lease expires without worker cleanup");
  };
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("expired-lease.example")),false);
  assert.ok(storage.learnedDomains.includes("expired-lease.example"));
  directProbeHook=async()=>{
    directProbeHook=null;
    await send({type:"saveSettings",patch:{learnedDomains:[...storage.learnedDomains],manualRouteDomains:["manual-race.example"]}});
    assert.equal(evaluatePac(proxyConfig.pacScript.data)("https://manual-race.example/","manual-race.example"),"SOCKS5 proxy.example:1082");
  };
  directlyReachableHosts.add("manual-race.example");
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("manual-race.example")),false);
  assert.ok(storage.learnedDomains.includes("manual-race.example"),"a concurrent manual choice wins over automatic cleanup");
  directProbeHook=null;
  startWorker(); await send({type:"getState"});
  const probesAfterRestart=directProbeUrls.length;
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("still-blocked.example")),false);
  assert.equal(directProbeUrls.length,probesAfterRestart,"worker restart must not reset the stored check interval");

  await send({type:"saveSettings",patch:{learnedDomains:[...storage.learnedDomains,"mixed-transport.example","completed-smart.example"]}});
  for(const host of ["mixed-transport.example","completed-smart.example"]) {
    await workerGlobal.markAutoRouteOrigin(host,"main_frame",agedAt());
    directlyReachableHosts.add(host);
  }
  await listeners.beforeRequest({tabId:422,requestId:"mixed-socket",type:"websocket",url:"wss://mixed-transport.example/socket"});
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("mixed-transport.example")),false,"HTTP-root proof cannot clear a main route also used by WebSockets");
  startWorker();await send({type:"getState"});
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("mixed-transport.example")),false,"mixed protocol guard survives worker restart");
  tabUrls.set(423,"https://completed-smart.example/private?token=fixture");
  await listeners.beforeRequest({tabId:423,type:"main_frame",requestId:"main-smart",url:tabUrls.get(423)});
  await listeners.requestCompleted({tabId:423,type:"main_frame",requestId:"main-smart",url:tabUrls.get(423),statusCode:200,fromCache:false});
  assert.ok(storage.learnedDomains.includes("completed-smart.example"),"do not revalidate while page resources are still loading");
  await listeners.tabUpdated(423,{status:"complete"},{url:tabUrls.get(423),status:"complete"});
  assert.equal(storage.learnedDomains.includes("completed-smart.example"),false,"completed-tab event wires the periodic direct recheck");

  // Incomplete provenance is not permission to alter an old/manual route.
  await send({type:"saveSettings",patch:{learnedDomains:[...storage.learnedDomains,"incomplete-origin.example","dependency-race.example"]}});
  storage.autoRouteOrigins["incomplete-origin.example"]={requestType:"main_frame"};
  directlyReachableHosts.add("incomplete-origin.example");
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("incomplete-origin.example")),false);
  await workerGlobal.markAutoRouteOrigin("dependency-race.example","main_frame",agedAt());
  directlyReachableHosts.add("dependency-race.example");
  directProbeHook=async()=>{
    directProbeHook=null;
    const request={tabId:424,requestId:"dependency-during-check",type:"xmlhttprequest",url:"https://dependency-race.example/api",initiator:"https://dependency-race.example/"};
    await listeners.beforeRequest(request);
    await listeners.requestError({...request,error:"net::ERR_CONNECTION_RESET"});
  };
  assert.equal(await workerGlobal.maybeRecheckAutomaticDirectRoute(completed("dependency-race.example")),false);
  assert.ok(storage.learnedDomains.includes("dependency-race.example"),"a resource failure during a check vetoes automatic removal");
  directProbeHook=null;

  await send({type:"saveSettings",patch:{ignoredDomains:["skip.manual-scope.example"],addRoute:"*.manual-scope.example"}});
  let scopedPac = evaluatePac(proxyConfig.pacScript.data);
  const routeFor = (pac, host) => pac("https://" + host + "/", host);
  assert.equal(routeFor(scopedPac,"manual-scope.example"),"SOCKS5 proxy.example:1082");
  assert.equal(routeFor(scopedPac,"deep.api.manual-scope.example"),"SOCKS5 proxy.example:1082");
  assert.equal(routeFor(scopedPac,"skip.manual-scope.example"),"DIRECT");
  assert.equal(routeFor(scopedPac,"manual-scope.example.other.example"),"DIRECT");
  assert.equal((await send({type:"saveSettings",patch:{addRoute:"*."+["co","uk"].join(".")}})).ok,false);
  const provider = ["amazonaws","com"].join(".");
  const delegated = "tenant.s3." + provider;
  await send({type:"saveSettings",patch:{addRoute:"*."+provider}});
  scopedPac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(routeFor(scopedPac,delegated),"DIRECT","nested shared hosting has a different registration boundary");
  assert.equal(workerGlobal.isLearned(delegated,["*."+provider]),false);

  await send({type:"saveSettings",patch:{autoSiteScope:true}});
  const scopeTest = {tabId:425,type:"main_frame",url:"https://login.auto-scope.example/"};
  await listeners.requestError({...scopeTest,error:"net::ERR_NAME_NOT_RESOLVED"});
  assert.ok(storage.learnedDomains.includes("*.auto-scope.example"),"opt-in creates the site rule only after eligible automatic learning");
  scopedPac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(routeFor(scopedPac,"api.auto-scope.example"),"SOCKS5 proxy.example:1082; DIRECT");
  assert.equal(scopedPac("wss://api.auto-scope.example/","api.auto-scope.example"),"SOCKS5 proxy.example:1082");
  await send({type:"saveSettings",patch:{addRoute:"api.auto-scope.example"}});
  scopedPac = evaluatePac(proxyConfig.pacScript.data);
  assert.equal(routeFor(scopedPac,"api.auto-scope.example"),"SOCKS5 proxy.example:1082","manual host keeps priority over an automatic site rule");
  startWorker(); await send({type:"getState"});
  assert.equal(routeFor(evaluatePac(proxyConfig.pacScript.data),"auth.auto-scope.example"),"SOCKS5 proxy.example:1082; DIRECT");

  process.stdout.write("background tests passed\n");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
