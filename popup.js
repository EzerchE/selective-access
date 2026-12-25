const elements = {
  enabled: document.querySelector("#enabled"),
  statusCard: document.querySelector("#statusCard"),
  statusTitle: document.querySelector("#statusTitle"),
  statusText: document.querySelector("#statusText"),
  currentDomain: document.querySelector("#currentDomain"),
  siteAction: document.querySelector("#siteAction"),
  routeForm: document.querySelector("#routeForm"),
  routeInput: document.querySelector("#routeInput"),
  routeSubdomains: document.querySelector("#routeSubdomains"),
  routeScopeHint: document.querySelector("#routeScopeHint"),
  addRoute: document.querySelector("#addRoute"),
  autoSiteScope: document.querySelector("#autoSiteScope"),
  tabRouted: document.querySelector("#tabRouted"),
  tabIgnored: document.querySelector("#tabIgnored"),
  domainList: document.querySelector("#domainList"),
  domainCount: document.querySelector("#domainCount"),
  ignoredList: document.querySelector("#ignoredList"),
  ignoredCount: document.querySelector("#ignoredCount"),
  proxyPort: document.querySelector("#proxyPort"),
  proxyMode: document.querySelector("#proxyMode"),
  proxyType: document.querySelector("#proxyType"),
  proxyHost: document.querySelector("#proxyHost"),
  proxyPortInput: document.querySelector("#proxyPortInput"),
  customProxyFields: document.querySelector("#customProxyFields"),
  lanProxyHelp: document.querySelector("#lanProxyHelp"),
  saveProxy: document.querySelector("#saveProxy"),
  proxyStatus: document.querySelector("#proxyStatus"),
  proxyStatusTitle: document.querySelector("#proxyStatusTitle"),
  proxyStatusText: document.querySelector("#proxyStatusText"),
  refreshProxyStatus: document.querySelector("#refreshProxyStatus"),
  gatewayHelpLinks: document.querySelector("#gatewayHelpLinks"),
  finishSetup: document.querySelector("#finishSetup"),
  notice: document.querySelector("#notice"),
  retry: document.querySelector("#retry"),
  appVersion: document.querySelector("#appVersion"),
  diagnosticCard: document.querySelector("#diagnosticCard"),
  diagnosticTitle: document.querySelector("#diagnosticTitle"),
  diagnosticText: document.querySelector("#diagnosticText"),
  checkStatus: document.querySelector("#checkStatus"),
  diagnosticPrivacy: document.querySelector("#diagnosticPrivacy"),
  testNotification: document.querySelector("#testNotification"),
  reloadExtension: document.querySelector("#reloadExtension"),
  githubUpdates: document.querySelector("#githubUpdates"),
  checkUpdates: document.querySelector("#checkUpdates"),
  applyUpdate: document.querySelector("#applyUpdate"),
  openUpdateManager: document.querySelector("#openUpdateManager"),
  updateStatus: document.querySelector("#updateStatus"),
  debugEnabled: document.querySelector("#debugEnabled"),
  debugControls: document.querySelector("#debugControls"),
  debugLog: document.querySelector("#debugLog"),
  copyDebugLog: document.querySelector("#copyDebugLog"),
  clearDebugLog: document.querySelector("#clearDebugLog")
};

const EXPECTED_SCHEMA_VERSION = 12;

let currentHost = null;
let currentOrigin = null;
let currentTabId = null;
let currentState = null;
let protocolReady = true;
let saving = false;
let checkingGlobalStatus = false;
let checkingProxyStatus = false;
let learnedDomains = [];
let ignoredDomains = [];
let activeList = "routed";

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

function isCovered(host, domains) {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isLearned(host, domains) {
  return domains.some(rule => SiteScope.matches(host, rule));
}

function withoutCover(domains, host) {
  return domains.filter((domain) => !(host === domain || host.endsWith(`.${domain}`)));
}

// Icon-only row action. The label is both the tooltip and the accessible name,
// which is what lets the list drop the paragraphs that used to explain each
// glyph underneath it.
function iconButton(glyph, label, className, onClick) {
  const button = document.createElement("button");
  button.className = className;
  button.type = "button";
  button.textContent = glyph;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}

function domainRow(domain, actions) {
  const row = document.createElement("div");
  row.className = "row";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = domain;
  name.title = domain;
  row.append(name, ...actions);
  return row;
}

function emptyState(message) {
  const empty = document.createElement("p");
  empty.className = "empty";
  empty.textContent = message;
  return empty;
}

function renderDomainList() {
  elements.domainList.replaceChildren();
  elements.domainCount.textContent = String(learnedDomains.length);

  if (learnedDomains.length === 0) {
    elements.domainList.append(emptyState(t("noLearnedTargets")));
    return;
  }

  for (const domain of learnedDomains) {
    elements.domainList.append(domainRow(domain, [
      iconButton("⊘", t("ignoreDomain", domain), "icon-btn", () => {
        save({
          learnedDomains: learnedDomains.filter((value) => value !== domain),
          ignoredDomains: [...ignoredDomains, SiteScope.base(domain)]
        });
      }),
      iconButton("×", t("removeDomain", domain), "icon-btn danger", () => {
        save({ learnedDomains: learnedDomains.filter((value) => value !== domain) });
      })
    ]));
  }
}

function renderIgnoredList() {
  elements.ignoredList.replaceChildren();
  elements.ignoredCount.textContent = String(ignoredDomains.length);

  if (ignoredDomains.length === 0) {
    elements.ignoredList.append(emptyState(t("noIgnoredTargets")));
    return;
  }

  for (const domain of ignoredDomains) {
    elements.ignoredList.append(domainRow(domain, [
      iconButton("↩", t("restoreDomain", domain), "icon-btn", () => {
        save({ ignoredDomains: ignoredDomains.filter((value) => value !== domain) });
      })
    ]));
  }
}

function setActiveList(name) {
  activeList = name;
  const routed = name === "routed";
  elements.tabRouted.classList.toggle("is-active", routed);
  elements.tabIgnored.classList.toggle("is-active", !routed);
  elements.tabRouted.setAttribute("aria-selected", String(routed));
  elements.tabIgnored.setAttribute("aria-selected", String(!routed));
  elements.domainList.hidden = !routed;
  elements.ignoredList.hidden = routed;
}

function showNotice(message, isError = false) {
  elements.notice.textContent = message;
  elements.notice.classList.toggle("error", isError);
  elements.notice.hidden = !message;
}

// The card describes the tab this popup was opened over, so the branches run
// from the conditions that make the whole extension unusable down to the ones
// that only concern this one host.
function describeTab(state, { versionMismatch, hasControlError, hasGatewayError, learned, ignored }) {
  if (versionMismatch) {
    return { tone: "is-error", title: t("reloadRequired"), detail: t("reloadInstruction") };
  }
  if (state.proxyMode === "unset") {
    return { tone: "is-error", title: t("proxySetupRequired"), detail: t("proxySetupRequiredDetail") };
  }
  if (hasControlError) {
    return { tone: "is-error", title: t("gatewayUnavailable"), detail: t("proxyControlled") };
  }
  if (hasGatewayError) {
    return { tone: "is-error", title: t("gatewayUnavailable"), detail: state.lastProxyError };
  }
  if (!state.enabled) {
    return { tone: "is-off", title: t("accessDisabled"), detail: t("directMode") };
  }
  if (ignored) {
    return { tone: "is-off", title: t("stateIgnored"), detail: t("stateIgnoredDetail") };
  }
  if (learned) {
    return { tone: "is-on", title: t("stateRouted"), detail: t("stateRoutedDetail") };
  }
  return {
    tone: "is-on",
    title: t("detectionEnabled"),
    detail: state.lastDetectedDomain
      ? t("learnedSummary", [String(learnedDomains.length), state.lastDetectedDomain])
      : t("detectionWaiting")
  };
}

function render(state) {
  currentState = state;
  learnedDomains = Array.isArray(state.learnedDomains) ? [...state.learnedDomains] : [];
  ignoredDomains = Array.isArray(state.ignoredDomains) ? [...state.ignoredDomains] : [];
  elements.autoSiteScope.checked = Boolean(state.autoSiteScope);
  const versionMismatch = state.schemaVersion !== EXPECTED_SCHEMA_VERSION;
  protocolReady = !versionMismatch;
  elements.enabled.checked = state.enabled;
  elements.enabled.disabled = versionMismatch;
  const proxyConfigured = state.proxyMode !== "unset";
  elements.siteAction.disabled = versionMismatch || !proxyConfigured || !currentHost;
  elements.addRoute.disabled = versionMismatch || !proxyConfigured;
  elements.autoSiteScope.disabled = versionMismatch;
  updateRouteScopeHint();
  elements.retry.disabled = versionMismatch;
  renderDomainList();
  renderIgnoredList();
  setActiveList(activeList);
  elements.proxyPort.textContent = `${state.proxyHost || "127.0.0.1"}:${state.proxyPort}`;
  elements.proxyMode.value = ["local", "custom"].includes(state.proxyMode) ? state.proxyMode : "unset";
  elements.proxyType.value = state.proxyType || "socks5";
  elements.proxyHost.value = state.proxyHost || "127.0.0.1";
  elements.proxyPortInput.value = String(state.proxyPort || 1080);
  elements.customProxyFields.hidden = elements.proxyMode.value !== "custom";
  elements.lanProxyHelp.hidden = elements.proxyMode.value !== "custom";
  elements.gatewayHelpLinks.hidden = elements.proxyMode.value !== "local";
  elements.debugEnabled.checked = Boolean(state.debugEnabled);
  elements.debugControls.hidden = !state.debugEnabled;
  elements.debugLog.textContent = Array.isArray(state.debugLog) && state.debugLog.length
    ? state.debugLog.map((entry) => JSON.stringify(entry)).join("\n")
    : t("noLogs");

  const hasControlError = ["not_controllable", "controlled_by_other_extensions"]
    .includes(state.levelOfControl);
  const ignored = Boolean(currentHost && isCovered(currentHost, ignoredDomains));
  const learned = Boolean(currentHost && !ignored && isLearned(currentHost, learnedDomains));
  const hasGatewayError = Boolean(state.lastProxyError && learned);

  const tab = describeTab(state, {
    versionMismatch,
    hasControlError,
    hasGatewayError,
    learned,
    ignored
  });
  elements.statusCard.className = `tab-card ${tab.tone}`;
  elements.statusTitle.textContent = tab.title;
  elements.statusText.textContent = tab.detail;

  if (versionMismatch) {
    showNotice(t("backgroundOutdated"), true);
    return;
  }

  updateSiteAction();
  elements.siteAction.disabled = !proxyConfigured || !currentHost;
  renderDiagnostic(state);
  if (["denied", "failed"].includes(state.lastNotificationStatus)) {
    showNotice(
      t("notificationFailed", state.lastNotificationError || t("notificationSettingsHint")),
      true
    );
  }
}

function renderProxyStatus(result) {
  const status = result?.status || "error";
  const views = {
    unconfigured: ["is-warning", "proxyStatusUnconfigured", "proxyStatusUnconfiguredText"],
    local_ready: ["is-ready", "proxyStatusLocalReady", "proxyStatusLocalReadyText"],
    local_unavailable: ["is-error", "proxyStatusLocalUnavailable", "proxyStatusLocalUnavailableText"],
    custom_configured: ["is-ready", "proxyStatusCustomConfigured", "proxyStatusCustomConfiguredText"],
    control_error: ["is-error", "proxyStatusControlError", "proxyStatusControlErrorText"],
    disabled: ["is-warning", "proxyStatusDisabled", "proxyStatusDisabledText"]
  };
  const [tone, titleKey, textKey] = views[status] || ["is-error", "proxyStatusCheckFailed", "proxyStatusCheckFailedText"];
  elements.proxyStatus.className = `proxy-health ${tone}`;
  elements.proxyStatusTitle.textContent = t(titleKey);
  elements.proxyStatusText.textContent = t(textKey);
  elements.gatewayHelpLinks.hidden = result?.mode !== "local";
  elements.finishSetup.hidden = !onboardingMode || !["local_ready", "custom_configured"].includes(status);
}

async function refreshProxyStatus() {
  if (checkingProxyStatus) return;
  checkingProxyStatus = true;
  elements.refreshProxyStatus.disabled = true;
  elements.proxyStatus.className = "proxy-health is-checking";
  elements.proxyStatusTitle.textContent = t("proxyStatusChecking");
  elements.proxyStatusText.textContent = t("proxyStatusCheckingText");
  try {
    const response = await sendMessage({ type: "checkProxyStatus" });
    renderProxyStatus(response.result);
  } catch (_error) {
    renderProxyStatus({ status: "error", mode: currentState?.proxyMode });
  } finally {
    checkingProxyStatus = false;
    elements.refreshProxyStatus.disabled = false;
  }
}

function renderDiagnostic(state) {
  const scopedIssue = state.tabIssue?.mainHost === currentHost ? state.tabIssue : null;
  if (scopedIssue) state = { ...state, lastIssueType: "route_failed", lastIssueDomain: scopedIssue.domain };
  const diagnosticHost = scopedIssue?.domain || currentHost;
  const issueMatches = Boolean(scopedIssue || (currentHost && state.lastIssueDomain === currentHost &&
    state.lastIssueType !== "client_filter_blocked"));
  const globalCheck = state.lastGlobalCheck?.domain === diagnosticHost ? state.lastGlobalCheck : null;
  const showClientFilter = !issueMatches && !globalCheck && Boolean(currentHost && state.clientFilterHost === currentHost);
  elements.diagnosticCard.hidden = !issueMatches && !globalCheck && !showClientFilter;
  if (elements.diagnosticCard.hidden) return;

  elements.diagnosticCard.className = "diag";
  elements.checkStatus.hidden = false;
  elements.checkStatus.disabled = checkingGlobalStatus;
  elements.checkStatus.textContent = checkingGlobalStatus ? t("checkingContinents") : t("checkGlobalStatus");
  elements.diagnosticPrivacy.hidden = false;

  if (globalCheck) {
    const locationText = t("locationsResponded", [String(globalCheck.reachable), String(globalCheck.total || 3)]);
    if (globalCheck.status === "online") {
      elements.diagnosticCard.classList.add("is-online");
      elements.diagnosticTitle.textContent = t("siteOnline");
      elements.diagnosticText.textContent = t("siteOnlineDetail", locationText);
    } else if (globalCheck.status === "likely_down") {
      elements.diagnosticCard.classList.add("is-down");
      elements.diagnosticTitle.textContent = t("outageLikely");
      elements.diagnosticText.textContent = t("outageLikelyDetail");
    } else if (globalCheck.status === "regional") {
      elements.diagnosticTitle.textContent = t("regionalIssue");
      elements.diagnosticText.textContent = t("regionalIssueDetail", locationText);
    } else {
      elements.diagnosticTitle.textContent = t("statusInconclusive");
      elements.diagnosticText.textContent = t("statusInconclusiveDetail");
    }
    return;
  }

  if (showClientFilter) {
    elements.checkStatus.hidden = true;
    elements.diagnosticPrivacy.hidden = true;
    elements.diagnosticTitle.textContent = t("clientFilterTitle");
    elements.diagnosticText.textContent = t("clientFilterDetail");
  } else if (state.lastIssueType === "direct_recovery") {
    elements.checkStatus.hidden = true;
    elements.diagnosticPrivacy.hidden = true;
    elements.diagnosticTitle.textContent = t("directRecoveryTitle");
    elements.diagnosticText.textContent = t("directRecoveryDetail");
  } else if (state.lastIssueType === "gateway_recovering") {
    elements.checkStatus.hidden = true;
    elements.diagnosticPrivacy.hidden = true;
    elements.diagnosticTitle.textContent = t("gatewayRecoveringTitle");
    elements.diagnosticText.textContent = t("gatewayRecoveringDetail");
  } else if (state.lastIssueType === "gateway_unavailable") {
    elements.checkStatus.hidden = true;
    elements.diagnosticPrivacy.hidden = true;
    const customProxy = state.proxyMode === "custom";
    elements.diagnosticTitle.textContent = t(customProxy ? "proxyUnavailable" : "gatewayUnavailable");
    elements.diagnosticText.textContent = t(customProxy ? "proxyUnavailableDetail" : "gatewayUnavailableDetail");
  } else if (state.lastIssueType === "route_failed") {
    const dependency = scopedIssue && scopedIssue.domain !== currentHost;
    elements.diagnosticTitle.textContent = t(dependency ? "dependencyIssueTitle" : "routeFailedTitle");
    elements.diagnosticText.textContent = dependency ? t("dependencyIssueDetail", scopedIssue.domain) : t("routeFailedDetail");
  } else if (state.lastIssueType === "transient_reachable") {
    elements.diagnosticTitle.textContent = t("transientTitle");
    elements.diagnosticText.textContent = t("transientDetail");
  } else if (state.lastIssueType === "transient_unverified") {
    elements.diagnosticTitle.textContent = t("unverifiedTitle");
    elements.diagnosticText.textContent = t("unverifiedDetail");
  } else if (state.lastIssueType === "generic_failure") {
    elements.diagnosticTitle.textContent = t("genericFailureTitle");
    elements.diagnosticText.textContent = t("genericFailureDetail");
  } else if (state.lastIssueType === "slow_loading") {
    elements.diagnosticTitle.textContent = t("slowLoadingTitle");
    elements.diagnosticText.textContent = t("slowLoadingDetail");
  } else {
    elements.diagnosticTitle.textContent = t("alternativeTitle");
    elements.diagnosticText.textContent = t("alternativeDetail");
  }
}

function updateSiteAction() {
  if (!currentHost) {
    // Nothing to act on, but the label is still read out, so it must not keep
    // advertising an action for whichever host was open last.
    elements.siteAction.textContent = t("routeNow");
    elements.siteAction.dataset.mode = "none";
    return;
  }
  const learned = isLearned(currentHost, learnedDomains);
  const ignored = isCovered(currentHost, ignoredDomains);
  const scopeRule = learnedDomains.find(rule => rule.startsWith("*.") && SiteScope.matches(currentHost, rule));
  elements.siteAction.textContent = ignored ? t("stopIgnoring") :
    scopeRule ? t("removeSiteScope", SiteScope.base(scopeRule)) : learned ? t("removeFromList") : t("routeNow");
  elements.siteAction.dataset.mode = ignored ? "unignore" : scopeRule ? "removeScope" : learned ? "remove" : "add";
  elements.siteAction.dataset.scopeRule = scopeRule || "";
}

async function sendMessage(message) {
  if (message.type === "getState") message = { ...message, tabId: currentTabId };
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || t("operationFailed"));
  return response;
}

async function loadCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = Number.isInteger(tab?.id) ? tab.id : null;
  currentHost = null;
  currentOrigin = null;
  for (const rawUrl of [tab?.pendingUrl, tab?.url]) {
    if (!rawUrl) continue;
    try {
      const url = new URL(rawUrl);
      if (!["http:", "https:"].includes(url.protocol)) continue;
      currentHost = normalizeDomain(url.hostname);
      if (currentHost) {
        currentOrigin = url.origin;
        break;
      }
    } catch {}
  }

  if (!currentHost && Number.isInteger(currentTabId)) {
    try {
      const context = await sendMessage({ type: "getTabContext", tabId: currentTabId });
      currentHost = normalizeDomain(context.host);
    } catch {}
  }

  elements.currentDomain.textContent = currentHost || t("pageUnavailable");
  // The host ellipsises, and the list rows already carry the full value in a
  // title, so a long host should not be the one place it is unreadable.
  elements.currentDomain.title = currentHost || "";
  if (currentHost && !elements.routeInput.value) elements.routeInput.value = currentHost;
  elements.siteAction.disabled = !currentHost;
}

function setBusy(busy) {
  saving = busy;
  elements.siteAction.disabled = busy || !protocolReady || currentState?.proxyMode === "unset" || !currentHost;
  elements.retry.disabled = busy || !protocolReady;
  elements.enabled.disabled = busy || !protocolReady;
  elements.autoSiteScope.disabled = busy || !protocolReady;
  elements.addRoute.disabled = busy || !protocolReady || currentState?.proxyMode === "unset";
}

async function save(patch = {}, routeProbeUrl) {
  if (!protocolReady) {
    showNotice(t("refreshBeforeContinue"), true);
    return;
  }
  setBusy(true);
  showNotice("");

  try {
    const changes = { ...patch };
    if (changes.learnedDomains) changes.learnedDomains = [...new Set(changes.learnedDomains
      .map(rule => SiteScope.normalize(rule, normalizeDomain)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (changes.ignoredDomains) changes.ignoredDomains = [...new Set(changes.ignoredDomains
      .map(normalizeDomain).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const response = await sendMessage({
      type: "saveSettings",
      patch: changes,
      ...(routeProbeUrl ? { routeProbeUrl } : {})
    });
    const stateResponse = await sendMessage({ type: "getState" });
    render(stateResponse.state);
    await refreshProxyStatus();

    if (response.state.applyResult?.ok === false) {
      showNotice(response.state.applyResult.error, true);
    } else if (elements.notice.hidden) {
      // render() leaves a standing problem in the notice, such as a refused
      // notification permission. Overwriting it with the success line would
      // swallow that warning on every change the user makes.
      showNotice(t("settingsApplied"));
    }
  } catch (error) {
    showNotice(error.message, true);
    if (patch.addRoute || patch.manualRouteDomains?.length) {
      elements.notice.scrollIntoView?.({ block: "nearest" });
    }
  } finally {
    setBusy(false);
  }
}

elements.enabled.addEventListener("change", () => {
  save({ enabled: elements.enabled.checked });
});

elements.proxyMode.addEventListener("change", () => {
  elements.customProxyFields.hidden = elements.proxyMode.value !== "custom";
  elements.lanProxyHelp.hidden = elements.proxyMode.value !== "custom";
  elements.gatewayHelpLinks.hidden = elements.proxyMode.value !== "local";
  renderProxyStatus({ status: "unconfigured", mode: elements.proxyMode.value });
  if (elements.proxyMode.value === "custom" && elements.proxyHost.value === "127.0.0.1") {
    elements.proxyHost.value = "";
  }
});

elements.saveProxy.addEventListener("click", () => {
  if (elements.proxyMode.value === "unset") {
    showNotice(t("proxyChoiceRequired"), true);
    return;
  }
  const custom = elements.proxyMode.value === "custom";
  save({
    proxyMode: custom ? "custom" : "local",
    proxyType: custom ? elements.proxyType.value : "socks5",
    proxyHost: custom ? elements.proxyHost.value : "127.0.0.1",
    proxyPort: custom ? Number(elements.proxyPortInput.value) : 1080
  });
});

elements.refreshProxyStatus.addEventListener("click", () => {
  refreshProxyStatus();
});

elements.finishSetup.addEventListener("click", () => window.close());

elements.reloadExtension.addEventListener("click", () => chrome.runtime.reload());

async function configureUpdateControls() {
  if (!chrome.management?.getSelf) return;
  try {
    const extension = await chrome.management.getSelf();
    if (extension.installType !== "normal") return;
    elements.githubUpdates.hidden = true;
    elements.checkUpdates.hidden = !chrome.runtime.requestUpdateCheck;
    if (elements.checkUpdates.hidden) {
      elements.updateStatus.textContent = t("updateFailed");
      elements.openUpdateManager.hidden = false;
    }
  } catch {
    // Keep the release link when the browser cannot determine the source.
  }
}

elements.checkUpdates.addEventListener("click", async () => {
  if (elements.checkUpdates.disabled) return;
  elements.checkUpdates.disabled = true;
  elements.applyUpdate.hidden = true;
  elements.openUpdateManager.hidden = true;
  elements.updateStatus.textContent = t("updateChecking");
  try {
    const status = await new Promise((resolve, reject) => {
      chrome.runtime.requestUpdateCheck((result) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(typeof result === "string" ? result : result?.status);
      });
    });
    const messages = {
      no_update: "updateCurrent",
      throttled: "updateThrottled",
      update_available: "updateAvailable"
    };
    const message = messages[status] || "updateFailed";
    elements.updateStatus.textContent = t(message);
    elements.applyUpdate.hidden = status !== "update_available";
    elements.openUpdateManager.hidden = message !== "updateFailed" && status !== "throttled";
  } catch {
    elements.updateStatus.textContent = t("updateFailed");
    elements.openUpdateManager.hidden = false;
  } finally {
    elements.checkUpdates.disabled = false;
  }
});
elements.applyUpdate.addEventListener("click", () => chrome.runtime.reload());

elements.openUpdateManager.addEventListener("click", async () => {
  const url = /\bEdg\//.test(navigator.userAgent || "") ? "edge://extensions/" : "chrome://extensions/";
  try {
    await chrome.tabs.create({ url });
  } catch {
    elements.updateStatus.textContent = t("openUpdateManagerFailed", url);
  }
});

// The background learns targets on its own while the popup is open, and the
// popup used to show whatever it read when it opened. These are the stored keys
// that change what it renders; debugLog is left out because it is written in
// batches every few hundred milliseconds and sits behind Advanced anyway.
const LIVE_KEYS = [
  "enabled",
  "learnedDomains",
  "autoSiteScope",
  "ignoredDomains",
  "lastDetectedDomain",
  "lastProxyError",
  "lastIssueType",
  "lastIssueDomain",
  "lastGlobalCheck",
  "lastNotificationStatus",
  "debugEnabled",
  "proxyMode",
  "proxyType",
  "proxyHost",
  "proxyPort"
];

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  // A save of our own already re-renders, and a global check renders when it
  // settles; reacting again would fight whichever is in flight.
  const localChanged = areaName === "local" && LIVE_KEYS.some((key) => Object.hasOwn(changes, key));
  const sessionChanged = areaName === "session" && Object.hasOwn(changes, "runtimeState");
  if ((!localChanged && !sessionChanged) || saving || checkingGlobalStatus) return;
  sendMessage({ type: "getState" })
    .then((response) => render(response.state))
    .catch(() => {});
});

elements.tabRouted.addEventListener("click", () => setActiveList("routed"));
elements.tabIgnored.addEventListener("click", () => setActiveList("ignored"));

function selectedRoute() {
  const host = normalizeDomain(elements.routeInput.value || currentHost);
  if (!elements.routeSubdomains.checked) return host;
  const root = SiteScope.root(host);
  return root ? "*." + root : null;
}

function updateRouteScopeHint() {
  const route = selectedRoute();
  elements.routeScopeHint.textContent = elements.routeSubdomains.checked && route
    ? t("routeScopePreview", SiteScope.base(route)) : "";
}

elements.routeInput.addEventListener("input", updateRouteScopeHint);
elements.routeSubdomains.addEventListener("change", updateRouteScopeHint);
elements.autoSiteScope.addEventListener("change", () => save({ autoSiteScope: elements.autoSiteScope.checked }));
elements.routeForm.addEventListener("submit", event => {
  event.preventDefault();
  if (saving || elements.addRoute.disabled) return;
  const route = selectedRoute();
  if (!route) return showNotice(t("invalidRouteDomain"), true);
  const input = elements.routeInput.value;
  return save({ addRoute: route }, input === currentHost ? currentOrigin : input);
});

elements.siteAction.addEventListener("click", () => {
  if (!currentHost) return;

  if (elements.siteAction.dataset.mode === "unignore") {
    save({ ignoredDomains: withoutCover(ignoredDomains, currentHost) });
    return;
  }

  if (elements.siteAction.dataset.mode === "add") {
    return save({ addRoute: currentHost }, currentOrigin);
  }

  const removed = elements.siteAction.dataset.mode === "removeScope" ? elements.siteAction.dataset.scopeRule :
    elements.siteAction.dataset.mode === "remove" ? currentHost : null;
  const nextDomains = removed
    ? learnedDomains.filter(domain => domain !== removed)
    : [...learnedDomains, currentHost];

  save({
    learnedDomains: nextDomains,
    ignoredDomains: withoutCover(ignoredDomains, currentHost)
  });
});

elements.retry.addEventListener("click", async () => {
  showNotice("");
  try {
    const response = await sendMessage({ type: "reapply" });
    render(response.state);
    showNotice(
      response.result.ok ? t("ruleReapplied") : response.result.error,
      !response.result.ok
    );
  } catch (error) {
    showNotice(error.message, true);
  }
});

elements.copyDebugLog.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(elements.debugLog.textContent);
    showNotice(t("logCopied"));
  } catch (error) {
    showNotice(t("logCopyFailed", error.message), true);
  }
});

elements.debugEnabled.addEventListener("change", () => {
  save({ debugEnabled: elements.debugEnabled.checked });
});

elements.clearDebugLog.addEventListener("click", async () => {
  try {
    await sendMessage({ type: "clearDebugLog" });
    elements.debugLog.textContent = t("noLogs");
    showNotice(t("logCleared"));
  } catch (error) {
    showNotice(error.message, true);
  }
});

elements.testNotification.addEventListener("click", async () => {
  showNotice("");
  elements.testNotification.disabled = true;
  try {
    const response = await sendMessage({ type: "testNotification" });
    showNotice(
      response.result.ok
        ? response.result.warning || t("testNotificationSent")
        : response.result.error,
      !response.result.ok
    );
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    elements.testNotification.disabled = false;
  }
});

elements.checkStatus.addEventListener("click", async () => {
  if (!currentHost || checkingGlobalStatus) return;
  checkingGlobalStatus = true;
  renderDiagnostic(currentState);
  showNotice("");
  try {
    const scopedIssue = currentState?.tabIssue?.mainHost === currentHost ? currentState.tabIssue : null;
    await sendMessage({ type: "checkGlobalStatus", domain: scopedIssue?.domain || currentHost, tabId: currentTabId });
    const response = await sendMessage({ type: "getState" });
    render(response.state);
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    checkingGlobalStatus = false;
    if (currentState) renderDiagnostic(currentState);
  }
});

const pageParams = new URLSearchParams(location.search);
const previewMode = pageParams.get("preview");
const onboardingMode = pageParams.get("onboarding") === "1";
if (onboardingMode) document.body.classList.add("onboarding");
(async () => {
  // In the extension i18nReady is already resolved, so this changes nothing
  // there. The development preview loads its message catalogue over fetch and
  // must not render a single label before that catalogue is in place.
  await i18nReady;
  // getManifest is synchronous in the extension; the development preview reads
  // the manifest over fetch, so the version is written once that has settled.
  elements.appVersion.textContent = `v${chrome.runtime.getManifest().version}`;
  void configureUpdateControls();

  if (previewMode) {
    if (previewMode === "store" || previewMode === "setup") {
      const response = await sendMessage({ type: "getState" });
      currentHost = previewMode === "store" ? "portal.example" : null;
      elements.currentDomain.textContent = currentHost || t("pageUnavailable");
      render(response.state);
      await refreshProxyStatus();
      if (onboardingMode) {
        document.querySelector("#onboardingIntro").hidden = false;
        document.querySelector(".adv").open = true;
      }
      return;
    }
    currentHost = null;
    elements.currentDomain.textContent = t("pageUnavailable");
    elements.siteAction.disabled = true;
    render(previewMode === "legacy"
      ? {
          schemaVersion: EXPECTED_SCHEMA_VERSION - 1,
          enabled: false,
          proxyMode: "local",
          domains: ["legacy-target.example"],
          proxyPort: 1080,
          lastProxyError: null,
          levelOfControl: "controlled_by_this_extension"
        }
      : {
          schemaVersion: EXPECTED_SCHEMA_VERSION,
          enabled: true,
          proxyMode: "local",
          learnedDomains: [],
          ignoredDomains: [],
          lastDetectedDomain: null,
          proxyPort: 1080,
          lastProxyError: null,
          levelOfControl: "controlled_by_this_extension"
        });
    return;
  }

  try {
    await loadCurrentTab();
    const response = await sendMessage({ type: "getState" });
    render(response.state);
    await refreshProxyStatus();
    if (onboardingMode) {
      document.querySelector("#onboardingIntro").hidden = false;
      const advanced = document.querySelector(".adv");
      if (advanced) advanced.open = true;
      document.querySelector(".proxy-settings")?.scrollIntoView?.({ block: "start" });
    }
  } catch (error) {
    showNotice(error.message, true);
  }
})();
