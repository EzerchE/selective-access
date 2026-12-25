const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const popupHtml = fs.readFileSync(path.join(root, "popup.html"), "utf8");
const messages = JSON.parse(fs.readFileSync(
  path.join(root, "_locales", "en", "messages.json"),
  "utf8"
));

// A small DOM stand-in covering exactly what popup.js touches. Element ids come
// from popup.html, so a control renamed there fails this file too.
class FakeClassList {
  constructor(element) { this.element = element; }
  names() { return new Set(String(this.element.className).split(" ").filter(Boolean)); }
  add(name) {
    const names = this.names();
    names.add(name);
    this.element.className = [...names].join(" ");
  }
  toggle(name, force) {
    if (force) {
      this.add(name);
      return;
    }
    const names = this.names();
    names.delete(name);
    this.element.className = [...names].join(" ");
  }
  contains(name) { return this.names().has(name); }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toLowerCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.className = "";
    this.textContent = "";
    this.title = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.type = "";
    this.style = {};
    this.classList = new FakeClassList(this);
  }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }
  dispatch(type) {
    for (const handler of this.listeners[type] || []) handler({ type, preventDefault() {} });
  }
}

function buildDocument() {
  const byId = new Map();
  for (const match of popupHtml.matchAll(/\bid="([A-Za-z0-9_-]+)"/g)) {
    const element = new FakeElement("div");
    element.hidden = /\bhidden\b/.test(popupHtml.slice(match.index, popupHtml.indexOf(">", match.index)));
    byId.set(match[1], element);
  }
  return {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    byId,
    querySelector(selector) {
      assert.match(selector, /^#/, `unexpected selector: ${selector}`);
      const element = byId.get(selector.slice(1));
      assert.ok(element, `popup.html has no element for ${selector}`);
      return element;
    },
    querySelectorAll() { return []; },
    createElement(tagName) { return new FakeElement(tagName); }
  };
}

function createContext(options = {}) {
  const search = options.search || "";
  const tabUrl = options.tabUrl === undefined ? "https://portal.example/page?q=1" : options.tabUrl;
  const tabPendingUrl = options.tabPendingUrl || "";
  const document = buildDocument();
  const sent = [];
  const storageListeners = [];
  let currentState = options.state;

  const chrome = {
    management: options.installType && {
      async getSelf() { return { installType: options.installType }; }
    },
    i18n: {
      getMessage(key, substitutions) {
        const template = messages[key] && messages[key].message;
        if (typeof template !== "string") return "";
        const values = substitutions === undefined
          ? []
          : Array.isArray(substitutions) ? substitutions : [substitutions];
        return template.replace(/\$(\d)/g, (match, index) =>
          String(values[Number(index) - 1] ?? match));
      },
      getUILanguage: () => "en-US"
    },
    storage: {
      onChanged: {
        addListener(listener) { storageListeners.push(listener); }
      }
    },
    runtime: {
      getManifest: () => ({ version: "4.11.12" }),
      requestUpdateCheck: options.requestUpdateCheck,
      lastError: options.updateError,
      reload: options.reload,
      async sendMessage(message) {
        sent.push(message);
        if (message.type === "getTabContext") {
          return { ok: true, tabId: message.tabId, host: options.fallbackHost || null };
        }
        if (message.type === "saveSettings") {
          if (options.saveError) return { ok: false, error: options.saveError };
          currentState = { ...currentState, ...message.patch, applyResult: { ok: true } };
          if (options.staleAfterSave) currentState = { ...currentState, schemaVersion: 7 };
          return { ok: true, state: currentState };
        }
        if (message.type === "getState") return { ok: true, state: currentState };
        if (message.type === "checkGlobalStatus") return { ok: true, result: { status: "inconclusive" } };
        if (message.type === "checkProxyStatus") {
          const status = options.proxyStatus || (currentState.proxyMode === "unset"
            ? "unconfigured"
            : currentState.proxyMode === "custom" ? "custom_configured" : "local_ready");
          return { ok: true, result: { status, mode: currentState.proxyMode } };
        }
        if (message.type === "reapply") {
          return { ok: true, result: { ok: true }, state: currentState };
        }
        if (message.type === "clearDebugLog") return { ok: true };
        return { ok: false, error: "unsupported" };
      }
    },
    tabs: {
      create: options.createTab,
      async query() { return [{ id: 7, url: tabUrl, pendingUrl: tabPendingUrl }]; }
    }
  };

  const context = {
    document,
    chrome,
    console,
    URL,
    URLSearchParams,
    JSON,
    Promise,
    Array,
    Number,
    Boolean,
    String,
    Set,
    Date,
    setTimeout,
    clearTimeout,
    navigator: { language: "en-US", userAgent: options.userAgent, clipboard: { async writeText() {} } },
    location: { search },
    window: { close() {} }
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "i18n.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "assets/public-suffix-data.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "site-scope.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "popup.js"), "utf8"), context);
  // The background mutates stored state while the popup is open; the test needs
  // the same handle so a storage event has something new to read back.
  const setState = (next) => { currentState = next; };
  return { context, document, storageListeners, setState, sent };
}

// Runs popup-preview.js on its own. It backs chrome.i18n when the popup is
// opened as a plain web page, so a silent failure there leaves every label
// rendering as a raw message key.
async function loadPreviewShim(responses, language = "tr-TR") {
  const document = buildDocument();
  const requested = [];
  const context = {
    document,
    console,
    URL,
    URLSearchParams,
    JSON,
    Promise,
    Array,
    Set,
    String,
    Number,
    Boolean,
    setTimeout,
    clearTimeout,
    navigator: { language },
    location: { search: "?preview=1" },
    async fetch(url) {
      const key = String(url);
      requested.push(key);
      const responder = responses[key];
      if (!responder) return { ok: false, status: 404 };
      if (responder instanceof Error) throw responder;
      return { ok: true, status: 200, async json() { return responder; } };
    }
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "popup-preview.js"), "utf8"), context);
  await context.__i18nReady;
  return { context, document, requested };
}

function previewBanner(document) {
  return document.body.children.find((child) => child.id === "previewCatalogueError")
    || document.body.children.find((child) => child.attributes?.id === "previewCatalogueError")
    || document.body.children[0];
}

function baseState(overrides = {}) {
  return {
    schemaVersion: 12,
    enabled: true,
    learnedDomains: ["blocked.example", "portal.example"],
    ignoredDomains: ["ignored.example"],
    lastDetectedDomain: "blocked.example",
    proxyMode: "local",
    proxyType: "socks5",
    proxyHost: "127.0.0.1",
    proxyPort: 1080,
    lastProxyError: null,
    lastIssueType: null,
    lastIssueDomain: null,
    lastGlobalCheck: null,
    lastNotificationStatus: null,
    debugEnabled: false,
    debugLog: [],
    levelOfControl: "controlled_by_this_extension",
    ...overrides
  };
}

// Yields until the popup's asynchronous bootstrap has rendered.
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// The patch is built inside the vm realm, so its arrays fail a strict deep
// comparison against host arrays. Copying it back gives plain host values.
function lastSavePatch(sent) {
  const saves = sent.filter((message) => message.type === "saveSettings");
  assert.ok(saves.length > 0, "expected a saveSettings message");
  const patch = saves[saves.length - 1].patch;
  return Object.fromEntries(Object.entries(patch)
    .map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]));
}

(async () => {
  assert.match(popupHtml, /<header\b[^>]*>[\s\S]*?id="appVersion"[\s\S]*?<\/header>/);
  {
    const {document, sent} = createContext({state:baseState(),tabUrl:"https://api.portal.example/path"});
    await settle();
    assert.equal(document.querySelector("#routeInput").value,"api.portal.example");
    document.querySelector("#routeSubdomains").checked = true;
    document.querySelector("#routeForm").dispatch("submit");
    await settle();
    assert.equal(sent.find(message => message.type === "saveSettings")?.patch.addRoute,"*.portal.example");
    document.querySelector("#autoSiteScope").checked = true;
    document.querySelector("#autoSiteScope").dispatch("change");
    await settle();
    assert.equal(sent.filter(message => message.type === "saveSettings").at(-1)?.patch.autoSiteScope,true);
  }
  for (const [result, message, userAgent, managerUrl] of [
    ["no_update", "updateCurrent"],
    [{ status: "throttled" }, "updateThrottled", "Chrome/140 Edg/140", "edge://extensions/"],
    [{ status: "update_available", version: "4.11.13" }, "updateAvailable"],
    [undefined, "updateFailed", "Chrome/140", "chrome://extensions/"]
  ]) {
    let checks = 0;
    let reloads = 0;
    const opened = [];
    const { document } = createContext({
      state: baseState(), installType: "normal", userAgent,
      requestUpdateCheck(callback) { checks++; callback(result); },
      async createTab({ url }) { opened.push(url); },
      reload() { reloads++; }
    });
    await settle();
    const check = document.querySelector("#checkUpdates");
    const apply = document.querySelector("#applyUpdate");
    assert.equal(check.hidden, false);
    assert.equal(document.querySelector("#appVersion").textContent, "v4.11.12");
    assert.equal(document.querySelector("#githubUpdates").hidden, true);
    assert.equal(checks, 0, "the native update check only runs when clicked");
    check.dispatch("click");
    await settle();
    assert.equal(checks, 1);
    assert.equal(document.querySelector("#updateStatus").textContent, messages[message].message);
    assert.equal(apply.hidden, message !== "updateAvailable");
    if (!apply.hidden) apply.dispatch("click");
    assert.equal(reloads, message === "updateAvailable" ? 1 : 0);
    const manager = document.querySelector("#openUpdateManager");
    assert.equal(manager.hidden, !managerUrl);
    if (managerUrl) manager.dispatch("click");
    await settle();
    assert.deepEqual(opened, managerUrl ? [managerUrl] : []);
  }
  {
    const { document } = createContext({
      state: baseState(), installType: "normal",
      async createTab() { throw new Error("Browser block"); }
    });
    await settle();
    const manager = document.querySelector("#openUpdateManager");
    assert.equal(manager.hidden, false);
    manager.dispatch("click");
    await settle();
    assert.equal(document.querySelector("#updateStatus").textContent,
      messages.openUpdateManagerFailed.message.replace("$1", "chrome://extensions/"));
  }
  {
    const { document } = createContext({
      state: baseState(), installType: "development",
      requestUpdateCheck() { assert.fail("Unpacked installs must use GitHub releases"); }
    });
    await settle();
    assert.equal(document.querySelector("#checkUpdates").hidden, true);
    assert.equal(document.querySelector("#githubUpdates").hidden, false);
  }

  // popup.html and popup.js must agree on every control the popup drives.
  {
    const { document } = createContext({ state: baseState() });
    await settle();
    assert.equal(document.byId.has("proxyPort"), true);
    assert.equal(document.byId.has("saveProxy"), true);
    assert.equal(document.byId.has("proxyStatus"), true);
  }

  // A custom proxy is saved explicitly and normal domain lists are preserved.
  {
    const { document, sent } = createContext({ state: baseState() });
    await settle();
    document.querySelector("#proxyMode").value = "custom";
    document.querySelector("#proxyType").value = "socks5";
    document.querySelector("#proxyHost").value = "proxy.example";
    document.querySelector("#proxyPortInput").value = "1088";
    document.querySelector("#saveProxy").dispatch("click");
    await settle();
    const patch = lastSavePatch(sent);
    assert.equal(patch.proxyMode, "custom");
    assert.equal(patch.proxyHost, "proxy.example");
    assert.equal(patch.proxyPort, 1088);
  }

  // A matching schema renders both lists and leaves the controls usable.
  {
    const { document } = createContext({ state: baseState() });
    await settle();
    assert.equal(document.querySelector("#domainCount").textContent, "2");
    assert.equal(document.querySelector("#ignoredCount").textContent, "1");
    assert.equal(document.querySelector("#retry").disabled, false);
    assert.equal(document.querySelector("#siteAction").disabled, false);
    assert.equal(document.querySelector("#enabled").disabled, false);
    assert.equal(document.querySelector("#enabled").checked, true);
    assert.equal(document.querySelector("#currentDomain").textContent, "portal.example");
    assert.equal(document.querySelector("#statusCard").className, "tab-card is-on");
    const rows = document.querySelector("#domainList").children;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].children[0].textContent, "blocked.example");
  }

  // A fresh install is switched on but cannot learn or route until the person
  // explicitly chooses the bundled gateway or a custom proxy.
  {
    const { document } = createContext({ state: baseState({
      enabled: true,
      proxyMode: "unset",
      learnedDomains: [],
      lastDetectedDomain: null
    }) });
    await settle();
    assert.equal(document.querySelector("#enabled").checked, true);
    assert.equal(document.querySelector("#siteAction").disabled, true);
    assert.equal(document.querySelector("#statusTitle").textContent, messages.proxySetupRequired.message);
    assert.equal(document.querySelector("#proxyMode").value, "unset");
    assert.equal(document.querySelector("#proxyStatusTitle").textContent, messages.proxyStatusUnconfigured.message);
  }

  // A healthy bundled gateway makes completion explicit; a missing service
  // instead keeps the user on the setup screen with install/remove guidance.
  {
    const ready = createContext({ search: "?onboarding=1", state: baseState(), proxyStatus: "local_ready" });
    await settle();
    await settle();
    assert.equal(ready.document.querySelector("#proxyStatusTitle").textContent, messages.proxyStatusLocalReady.message);
    assert.equal(ready.document.querySelector("#finishSetup").hidden, false);

    const missing = createContext({ search: "?onboarding=1", state: baseState(), proxyStatus: "local_unavailable" });
    await settle();
    await settle();
    assert.equal(missing.document.querySelector("#proxyStatusTitle").textContent, messages.proxyStatusLocalUnavailable.message);
    assert.equal(missing.document.querySelector("#finishSetup").hidden, true);
    assert.equal(missing.document.querySelector("#gatewayHelpLinks").hidden, false);
  }

  // A stale background schema locks every control and keeps it locked on save.
  {
    const { document } = createContext({ state: baseState({ schemaVersion: 7 }) });
    await settle();
    assert.equal(document.querySelector("#enabled").disabled, true);
    assert.equal(document.querySelector("#retry").disabled, true);
    assert.equal(document.querySelector("#siteAction").disabled, true);
    assert.equal(
      document.querySelector("#notice").textContent,
      messages.backgroundOutdated.message
    );

    // Saving is refused outright while the schema is known to be stale.
    document.querySelector("#debugEnabled").dispatch("change");
    await settle();
    assert.equal(document.querySelector("#retry").disabled, true);
    assert.equal(
      document.querySelector("#notice").textContent,
      messages.refreshBeforeContinue.message
    );
  }

  // Regression: a save that starts healthy but reads back a stale schema used to
  // leave the save button enabled, because the handler re-enabled it in finally.
  {
    const { document } = createContext({ state: baseState(), staleAfterSave: true });
    await settle();
    assert.equal(document.querySelector("#retry").disabled, false);
    document.querySelector("#debugEnabled").dispatch("change");
    await settle();
    assert.equal(document.querySelector("#retry").disabled, true);
    assert.equal(document.querySelector("#enabled").disabled, true);
    assert.equal(document.querySelector("#siteAction").disabled, true);
  }

  // The gateway port is fixed by the local service: shown, never sent back.
  {
    const { document, sent } = createContext({ state: baseState() });
    await settle();
    assert.equal(document.querySelector("#proxyPort").textContent, "127.0.0.1:1080");
    document.querySelector("#debugEnabled").dispatch("change");
    await settle();
    assert.equal("proxyPort" in lastSavePatch(sent), false);
  }

  // The open tab is already routed, so the site action offers removal.
  {
    const { document, sent } = createContext({ state: baseState() });
    await settle();
    const siteAction = document.querySelector("#siteAction");
    assert.equal(siteAction.dataset.mode, "remove");
    assert.equal(siteAction.textContent, messages.removeFromList.message);
    siteAction.dispatch("click");
    await settle();
    assert.deepEqual(lastSavePatch(sent).learnedDomains, ["blocked.example"]);
    assert.equal(lastSavePatch(sent).addRoute, undefined);
  }

  // An unrouted tab offers to route it.
  {
    const { document, sent } = createContext({
      state: baseState({ learnedDomains: ["blocked.example"] })
    });
    await settle();
    assert.equal(document.querySelector("#siteAction").dataset.mode, "add");
    document.querySelector("#siteAction").dispatch("click");
    await settle();
    assert.equal(lastSavePatch(sent).addRoute, "portal.example");
    assert.equal(sent.find(message => message.type === "saveSettings").routeProbeUrl, "https://portal.example");
  }

  // A rejected proxy check is visible and leaves another attempt up to the user.
  {
    const warning = messages.manualRouteProxyFailed.message;
    const { document, sent } = createContext({
      state: baseState({ learnedDomains: [] }),
      saveError: warning
    });
    await settle();
    const siteAction = document.querySelector("#siteAction");
    siteAction.dispatch("click");
    await settle();
    assert.equal(document.querySelector("#notice").textContent, warning);
    assert.equal(document.querySelector("#notice").hidden, false);
    assert.equal(siteAction.disabled, false);
    assert.equal(siteAction.dataset.mode, "add");
    assert.equal(sent.filter(message => message.type === "saveSettings").length, 1);
  }

  // An ignored tab offers to restore it instead.
  {
    const { document } = createContext({
      state: baseState({ learnedDomains: [], ignoredDomains: ["portal.example"] })
    });
    await settle();
    assert.equal(document.querySelector("#siteAction").dataset.mode, "unignore");
    assert.equal(document.querySelector("#siteAction").textContent, messages.stopIgnoring.message);
  }

  // Ignoring a learned row moves only that row between the two lists.
  {
    const { document, sent } = createContext({ state: baseState() });
    await settle();
    const row = document.querySelector("#domainList").children[0];
    // Row actions are icon buttons now: the accessible name is what replaced
    // the paragraph that used to explain each glyph.
    const [name, ignore, remove] = row.children;
    assert.equal(name.textContent, "blocked.example");
    assert.equal(
      ignore.getAttribute("aria-label"),
      messages.ignoreDomain.message.replace("$1", "blocked.example")
    );
    assert.equal(
      remove.getAttribute("aria-label"),
      messages.removeDomain.message.replace("$1", "blocked.example")
    );
    ignore.dispatch("click");
    await settle();
    const patch = lastSavePatch(sent);
    assert.deepEqual(patch.learnedDomains, ["portal.example"]);
    assert.deepEqual(patch.ignoredDomains, ["blocked.example", "ignored.example"]);
  }

  // The segmented control shows one list at a time, and the chosen side has to
  // survive the re-render that every save triggers.
  {
    const { document } = createContext({ state: baseState() });
    await settle();
    assert.equal(document.querySelector("#domainList").hidden, false);
    assert.equal(document.querySelector("#ignoredList").hidden, true);
    assert.equal(document.querySelector("#tabRouted").classList.contains("is-active"), true);
    assert.equal(document.querySelector("#tabRouted").getAttribute("aria-selected"), "true");
    assert.equal(document.querySelector("#tabIgnored").getAttribute("aria-selected"), "false");

    document.querySelector("#tabIgnored").dispatch("click");
    assert.equal(document.querySelector("#domainList").hidden, true);
    assert.equal(document.querySelector("#ignoredList").hidden, false);
    assert.equal(document.querySelector("#tabIgnored").classList.contains("is-active"), true);
    assert.equal(document.querySelector("#tabRouted").classList.contains("is-active"), false);
    assert.equal(document.querySelector("#tabIgnored").getAttribute("aria-selected"), "true");

    document.querySelector("#debugEnabled").dispatch("change");
    await settle();
    assert.equal(document.querySelector("#ignoredList").hidden, false);
    assert.equal(document.querySelector("#domainList").hidden, true);
    assert.equal(document.querySelector("#domainCount").textContent, "2");
    assert.equal(document.querySelector("#ignoredCount").textContent, "1");
  }

  // A non-web tab leaves the site action unavailable rather than guessing a host.
  {
    const { document } = createContext({ state: baseState(), tabUrl: "chrome://extensions/" });
    await settle();
    assert.equal(document.querySelector("#siteAction").disabled, true);
    assert.equal(
      document.querySelector("#currentDomain").textContent,
      messages.pageUnavailable.message
    );
  }

  // A navigation can briefly hide tab.url. pendingUrl and the background's
  // tracked main host keep the popup useful instead of showing a false
  // "unavailable" state while the page is still loading.
  {
    const { document } = createContext({
      state: baseState(),
      tabUrl: "chrome://newtab/",
      tabPendingUrl: "https://pending.example/resource"
    });
    await settle();
    assert.equal(document.querySelector("#currentDomain").textContent, "pending.example");
    assert.equal(document.querySelector("#siteAction").disabled, false);
  }
  {
    const { document, sent } = createContext({
      state: baseState(),
      tabUrl: "",
      fallbackHost: "tracked.example"
    });
    await settle();
    assert.equal(document.querySelector("#currentDomain").textContent, "tracked.example");
    assert.equal(document.querySelector("#siteAction").disabled, false);
    assert.equal(sent.some((message) => message.type === "getTabContext"), true);
  }

  // A gateway error surfaces only when the open tab actually uses the gateway.
  {
    const { document } = createContext({
      state: baseState({ lastProxyError: "net::ERR_PROXY_CONNECTION_FAILED" })
    });
    await settle();
    assert.equal(document.querySelector("#statusCard").className, "tab-card is-error");
    assert.equal(
      document.querySelector("#statusTitle").textContent,
      messages.gatewayUnavailable.message
    );
  }
  {
    const { document } = createContext({
      state: baseState({
        learnedDomains: ["blocked.example"],
        lastProxyError: "net::ERR_PROXY_CONNECTION_FAILED"
      })
    });
    await settle();
    assert.equal(document.querySelector("#statusCard").className, "tab-card is-on");
  }

  // The diagnostic card stays hidden unless the issue belongs to the open tab.
  {
    const issue={domain:"api.portal.example",mainHost:"portal.example",requestType:"websocket"};
    const {document,sent,setState,storageListeners}=createContext({state:baseState({tabIssue:issue,lastIssueType:null})});
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden,false);
    assert.equal(document.querySelector("#diagnosticTitle").textContent,messages.dependencyIssueTitle.message);
    assert.match(document.querySelector("#diagnosticText").textContent,/api\.portal\.example/);
    assert.equal(sent.find(m=>m.type==="getState").tabId,7);
    assert.equal(sent.some(m=>m.type==="checkGlobalStatus"),false,"opening a diagnostic makes no external status request");
    document.querySelector("#checkStatus").dispatch("click");
    await settle();
    assert.equal(sent.find(m=>m.type==="checkGlobalStatus").domain,"api.portal.example");
    setState(baseState({tabIssue:null,lastIssueType:null}));
    for(const listener of storageListeners)listener({runtimeState:{newValue:{}}},"session");
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden,true,"resolved session issue disappears without reopening popup");
  }
  {
    const {document}=createContext({state:baseState({tabIssue:{domain:"api.other.example",mainHost:"other.example"},lastIssueType:null})});
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden,true);
  }
  {
    const { document } = createContext({
      state: baseState({ lastIssueType: "route_failed", lastIssueDomain: "other.example" })
    });
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden, true);
  }
  {
    const { document } = createContext({
      state: baseState({ lastIssueType: "slow_loading", lastIssueDomain: "portal.example" })
    });
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden, false);
    assert.equal(
      document.querySelector("#diagnosticTitle").textContent,
      messages.slowLoadingTitle.message
    );
    assert.equal(document.querySelector("#checkStatus").hidden, false);
  }
  {
    const { document } = createContext({
      state: baseState({ lastIssueType: "gateway_recovering", lastIssueDomain: "portal.example" })
    });
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden, false);
    assert.equal(document.querySelector("#checkStatus").hidden, true);
    assert.equal(
      document.querySelector("#diagnosticTitle").textContent,
      messages.gatewayRecoveringTitle.message
    );
  }
  {
    const { document } = createContext({
      state: baseState({ lastIssueType: "direct_recovery", lastIssueDomain: "portal.example" })
    });
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden, false);
    assert.equal(document.querySelector("#checkStatus").hidden, true);
    assert.equal(
      document.querySelector("#diagnosticTitle").textContent,
      messages.directRecoveryTitle.message
    );
  }

  // A failed custom proxy must explain endpoint availability, not invite a
  // third-party destination check that cannot diagnose this connection.
  {
    const { document } = createContext({state: baseState({proxyMode:"custom",lastIssueType:"gateway_unavailable",lastIssueDomain:"portal.example"})});
    await settle();
    assert.equal(document.querySelector("#diagnosticTitle").textContent,messages.proxyUnavailable.message);
    assert.equal(document.querySelector("#checkStatus").hidden,true);
    assert.equal(document.querySelector("#diagnosticPrivacy").hidden,true);
  }

  {
    const { document } = createContext({ state: baseState({ clientFilterHost: "portal.example" }) });
    await settle();
    assert.equal(document.querySelector("#diagnosticCard").hidden, false);
    assert.equal(document.querySelector("#diagnosticTitle").textContent, messages.clientFilterTitle.message);
    assert.equal(document.querySelector("#checkStatus").hidden, true);
    assert.equal(document.querySelector("#diagnosticPrivacy").hidden, true);
  }

  // The debug panel follows the stored flag and renders stored entries.
  {
    const { document } = createContext({
      state: baseState({
        debugEnabled: true,
        debugLog: [{ at: "2026-01-01T00:00:00.000Z", event: "learned" }]
      })
    });
    await settle();
    assert.equal(document.querySelector("#debugControls").hidden, false);
    assert.equal(document.querySelector("#debugEnabled").checked, true);
    assert.match(document.querySelector("#debugLog").textContent, /"event":"learned"/);
  }

  // The background learns targets on its own. The popup used to render whatever
  // it read when it opened, so a target learned while it was open never showed.
  {
    const { document, storageListeners, setState, sent } = createContext({ state: baseState() });
    await settle();
    assert.equal(storageListeners.length, 1, "the popup must subscribe to storage changes");
    assert.equal(document.querySelector("#domainCount").textContent, "2");

    const grown = ["blocked.example", "portal.example", "late-target.example"];
    setState(baseState({ learnedDomains: grown }));
    storageListeners[0]({ learnedDomains: { newValue: grown } }, "local");
    await settle();
    assert.equal(
      document.querySelector("#domainCount").textContent,
      "3",
      "a learned target must appear without reopening the popup"
    );
    assert.equal(document.querySelector("#domainList").children.length, 3);

    // A change the popup does not render must not cost a round trip.
    const before = sent.length;
    storageListeners[0]({ debugLog: { newValue: [{ event: "noise" }] } }, "local");
    await settle();
    assert.equal(sent.length, before, "debugLog churn must not trigger a refresh");

    // Another area is not ours.
    storageListeners[0]({ learnedDomains: { newValue: [] } }, "sync");
    await settle();
    assert.equal(document.querySelector("#domainCount").textContent, "3");
  }

  // Preview mode renders a healthy popup instead of the stale-schema error.
  {
    const { document } = createContext({ search: "?preview=1", state: baseState() });
    await settle();
    assert.equal(document.querySelector("#statusCard").className, "tab-card is-on");
    assert.equal(document.querySelector("#retry").disabled, false);
    assert.equal(document.querySelector("#currentDomain").textContent, messages.pageUnavailable.message);
    assert.equal(document.querySelector("#siteAction").disabled, true);
  }

  // The legacy preview deliberately exercises the stale-schema path.
  {
    const { document } = createContext({ search: "?preview=legacy", state: baseState() });
    await settle();
    assert.equal(document.querySelector("#statusCard").className, "tab-card is-error");
    assert.equal(
      document.querySelector("#statusTitle").textContent,
      messages.reloadRequired.message
    );
  }

  // The preview catalogue loader resolves real messages, not keys.
  {
    const turkish = JSON.parse(fs.readFileSync(
      path.join(root, "_locales", "tr", "messages.json"),
      "utf8"
    ));
    const { context, requested } = await loadPreviewShim({
      "manifest.json": { version: "9.9.9" },
      "_locales/tr/messages.json": turkish
    });
    // The shim reads the manifest instead of carrying a hardcoded version, so
    // the preview cannot drift a release behind the extension.
    assert.deepEqual(requested, ["manifest.json", "_locales/tr/messages.json"]);
    assert.equal(context.chrome.runtime.getManifest().version, "9.9.9");
    assert.equal(context.chrome.i18n.getUILanguage(), "tr");
    assert.equal(context.chrome.i18n.getMessage("routeNow"), turkish.routeNow.message);
    assert.equal(
      context.chrome.i18n.getMessage("learnedSummary", ["3", "portal.example"]),
      turkish.learnedSummary.message.replace("$1", "3").replace("$2", "portal.example")
    );
  }

  // A missing preferred locale falls back to English.
  {
    const { context, requested } = await loadPreviewShim({
      "_locales/en/messages.json": messages
    });
    assert.deepEqual(requested, [
      "manifest.json",
      "_locales/tr/messages.json",
      "_locales/en/messages.json"
    ]);
    assert.equal(context.chrome.i18n.getUILanguage(), "en");
    assert.equal(context.chrome.i18n.getMessage("routeNow"), messages.routeNow.message);
  }

  // An English UI language asks for English only.
  {
    const { requested } = await loadPreviewShim({ "_locales/en/messages.json": messages }, "en-US");
    assert.deepEqual(requested, ["manifest.json", "_locales/en/messages.json"]);
  }

  // When no catalogue loads at all the preview says so, rather than quietly
  // rendering raw message keys.
  {
    const { context, document } = await loadPreviewShim({});
    assert.equal(context.chrome.i18n.getMessage("routeNow"), "");
    const banner = previewBanner(document);
    assert.ok(banner, "the preview must report a catalogue it could not load");
    assert.match(banner.textContent, /could not load the message catalogue/i);
    assert.match(banner.textContent, /HTTP 404/);
  }

  // A network failure is reported the same way, with its own detail.
  {
    const { document } = await loadPreviewShim({
      "_locales/tr/messages.json": new Error("Failed to fetch"),
      "_locales/en/messages.json": new Error("Failed to fetch")
    });
    const banner = previewBanner(document);
    assert.ok(banner);
    assert.match(banner.textContent, /Failed to fetch/);
  }

  console.log("popup tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
