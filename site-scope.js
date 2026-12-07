"use strict";

const SiteScope = (() => {
  let suffixRules;

  function rules() {
    return suffixRules ??= new Set(globalThis.publicSuffixData.split("\n"));
  }

  function root(host) {
    if (!host || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || /^(?:\d+\.){3}\d+$/.test(host) ||
        host.endsWith(".localhost") || host.endsWith(".local")) return null;
    const labels = host.split(".");
    let suffixLength = 1;
    for (let index = 0; index < labels.length; index++) {
      const suffix = labels.slice(index).join(".");
      if (rules().has("!" + suffix)) {
        suffixLength = labels.length - index - 1;
        break;
      }
      if (rules().has(suffix) || (index + 1 < labels.length &&
          rules().has("*." + labels.slice(index + 1).join(".")))) {
        suffixLength = Math.max(suffixLength, labels.length - index);
      }
    }
    return labels.length > suffixLength ? labels.slice(-(suffixLength + 1)).join(".") : null;
  }

  function base(rule) {
    return rule.startsWith("*.") ? rule.slice(2) : rule;
  }

  function matches(host, rule) {
    const target = base(rule);
    return host === target || (target !== rule && host.endsWith("." + target) && root(host) === target);
  }

  function delegatedZones(domain) {
    return [...rules()].filter(rule => !rule.startsWith("!") && (rule.endsWith("." + domain)));
  }

  function normalize(rule, normalizeDomain) {
    const value = String(rule ?? "").trim();
    if (!value.startsWith("*.")) return normalizeDomain(value);
    const candidate = normalizeDomain(value.slice(2));
    return candidate && root(candidate) === candidate ? "*." + candidate : null;
  }

  return { root, base, matches, normalize, delegatedZones };
})();
