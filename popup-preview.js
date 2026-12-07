// Development support for the ?preview= view opened as a normal web page.
// A real chrome API exists inside the extension, so this file changes nothing
// there and must stay inert.
if (!globalThis.chrome?.runtime?.getManifest && location.protocol !== "chrome-extension:" &&
    new URLSearchParams(location.search).has("preview")) {
  // The popup reads every label through chrome.i18n, so the preview needs a
  // real catalogue rather than a stub that returns keys. It is fetched before
  // anything renders and exposed through globalThis.__i18nReady.
  let messages = {};
  let uiLanguage = "en";
  // Read from the manifest rather than hardcoded, so the preview cannot drift
  // a release behind the extension it is standing in for.
  let previewVersion = "0.0.0";

  // Not localized on purpose: localization is exactly what failed here.
  function reportCatalogueFailure(detail) {
    const banner = document.createElement("p");
    banner.id = "previewCatalogueError";
    banner.textContent =
      "Preview could not load the message catalogue, so every label below is a raw " +
      "message key. Serve the extension folder over HTTP rather than opening the " +
      "file directly. (" + detail + ")";
    banner.style.cssText =
      "margin:0;padding:10px 12px;background:#b91c1c;color:#fff;" +
      "font:12px/1.5 system-ui,sans-serif";
    document.body.prepend(banner);
  }

  globalThis.__i18nReady = (async () => {
    try {
      const manifest = await fetch("manifest.json");
      if (manifest.ok) previewVersion = (await manifest.json()).version || previewVersion;
    } catch {}

    const preferred = String(navigator.language || "en").toLowerCase().startsWith("tr")
      ? "tr"
      : "en";
    let lastDetail = "no locale was tried";
    for (const locale of [...new Set([preferred, "en"])]) {
      try {
        const response = await fetch(`_locales/${locale}/messages.json`);
        if (!response.ok) {
          lastDetail = `${locale}: HTTP ${response.status}`;
          continue;
        }
        messages = await response.json();
        uiLanguage = locale;
        return;
      } catch (error) {
        lastDetail = `${locale}: ${error.message}`;
      }
    }
    reportCatalogueFailure(lastDetail);
  })();

  let previewState = {
    schemaVersion: 12,
    enabled: true,
    learnedDomains: [],
    ignoredDomains: [],
    lastDetectedDomain: null,
    proxyPort: 1080,
    lastProxyError: null,
    lastIssueType: null,
    lastIssueDomain: null,
    lastGlobalCheck: null,
    debugEnabled: false,
    debugLog: [],
    levelOfControl: "controlled_by_this_extension"
  };
  const previewScenario = new URLSearchParams(location.search).get("preview");
  if (previewScenario === "store") {
    Object.assign(previewState, {
      proxyMode: "custom", proxyType: "https", proxyHost: "proxy.example", proxyPort: 8443,
      learnedDomains: ["media.example", "portal.example"],
      ignoredDomains: ["ignored.example"]
    });
  } else {
    previewState.proxyMode = "unset";
    previewState.proxyHost = "127.0.0.1";
  }

  globalThis.chrome = {
    i18n: {
      getUILanguage: () => uiLanguage,
      getMessage(key, substitutions) {
        const template = messages[key]?.message;
        if (typeof template !== "string") return "";
        const values = substitutions === undefined
          ? []
          : Array.isArray(substitutions) ? substitutions : [substitutions];
        return template.replace(/\$(\d)/g, (match, index) =>
          String(values[Number(index) - 1] ?? match));
      }
    },
    // The popup subscribes to storage changes so it can follow what the
    // background learns while it is open. Nothing drives that here, but the
    // shell has to exist or the subscription throws on load.
    storage: {
      onChanged: { addListener() {} }
    },
    runtime: {
      getManifest: () => ({ version: previewVersion }),
      async sendMessage(message) {
        if (message?.type === "saveSettings") {
          const { addRoute, ...patch } = message.patch || {};
          previewState = { ...previewState, ...patch };
          if (addRoute) previewState.learnedDomains = [...new Set([...previewState.learnedDomains, addRoute])].sort();
          return { ok: true, state: { ...previewState, applyResult: { ok: true } } };
        }
        if (message?.type === "getState") return { ok: true, state: previewState };
        if (message?.type === "checkProxyStatus") {
          return { ok: true, result: {
            status: previewState.proxyMode === "custom" ? "custom_configured"
              : previewState.proxyMode === "local" ? "local_unavailable" : "unconfigured",
            mode: previewState.proxyMode
          } };
        }
        if (message?.type === "reapply") {
          return { ok: true, result: { ok: true }, state: previewState };
        }
        if (message?.type === "testNotification") {
          return { ok: true, result: { ok: true, id: "preview-test" } };
        }
        if (message?.type === "clearDebugLog") {
          previewState = { ...previewState, debugLog: [] };
          return { ok: true };
        }
        return { ok: false, error: t("previewUnsupported") };
      }
    },
    tabs: {
      async query() {
        return [{ id: 1, url: "https://portal.example/" }];
      }
    }
  };
}
