"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
// The walk below reads the working tree, not git, so local-only material has
// to be named here as well as in .gitignore -- "ops" already works this way.
// Anything that ever reached a commit is still covered by the --history scan.
const excludedDirectories = new Set([".git", "node_modules", "ops", "agent-work", "dist"]);
const binaryExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".ico", ".exe"]);
const publicHostAllowlist = new Set([
  "api.globalping.io",
  "buymeacoffee.com",
  "chromewebstore.google.com",
  "cloudflare-dns.com",
  "developer.chrome.com",
  "dns.google",
  "donate.ezerche.com",
  "github.com",
  "globalping.io",
  "microsoft.net",
  "microsoftedge.microsoft.com",
  "www.w3.org"
]);
const publicTlds = new Set([
  "app", "biz", "cc", "co", "com", "dev", "info", "io", "me", "net", "online", "org", "site", "tv", "xyz"
]);

function walk(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(absolute));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}

function relative(file) {
  return path.relative(root, file).replaceAll("\\", "/");
}

function fail(message) {
  throw new Error(message);
}

function unapprovedPublicHosts(content) {
  const hosts = new Set();
  const pattern = /(?:(?:https?|wss?):\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}/gi;
  for (const match of content.matchAll(pattern)) {
    const value = match[0].toLowerCase().replace(/^(?:https?|wss?):\/\//, "");
    const host = value.replace(/\.$/, "");
    const tld = host.split(".").at(-1);
    if (!publicTlds.has(tld)) continue;
    if (host.startsWith("system.")) continue;
    if (host.endsWith(".example") ||
        ["example.com", "example.net", "example.org"].some((reserved) =>
          host === reserved || host.endsWith(`.${reserved}`)) ||
        publicHostAllowlist.has(host)) continue;
    hosts.add(host);
  }
  return [...hosts];
}

const files = walk(root);

const popupHtml = fs.readFileSync(path.join(root, "popup.html"), "utf8");
if (/<script\b[^>]*\bsrc=["']https?:\/\//i.test(popupHtml)) {
  fail("Popup uzak JavaScript yuklememelidir.");
}
if (!popupHtml.includes('href="https://buymeacoffee.com/ezerche"') ||
    !popupHtml.includes('rel="noopener noreferrer"')) {
  fail("Popup destek baglantisi guvenli harici baglanti nitelikleriyle bulunmalidir.");
}

for (const file of files) {
  const name = path.basename(file);
  const extension = path.extname(file).toLowerCase();
  if (/^(?:\.env(?:\..*)?|id_rsa|id_ed25519)$/i.test(name) ||
      /^\.(?:pem|key|pfx|p12|log|db|sqlite)$/i.test(extension)) {
    fail(`Yasakli dosya bulundu: ${relative(file)}`);
  }
  if (extension === ".ps1") fail(`PowerShell betigi bulunmamalidir: ${relative(file)}`);
}

function hasSensitiveData(content) {
  // Public browser-store listing URLs contain extension IDs by design.
  const withoutStoreLinks = content.replace(
    /https:\/\/(?:microsoftedge\.microsoft\.com\/addons\/detail\/|chromewebstore\.google\.com\/detail\/automatic-access\/)[a-p]{32}(?:\?hl=tr)?(?=[\s)>"']|$)/g,
    ""
  );
  return sensitivePatterns.some((pattern) => pattern.test(withoutStoreLinks));
}

const sensitivePatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /gh[opusr]_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /C:\\Users\\[^\\\s]+/,
  /[A-Z]:\/Users\/[^/\s]+/i,
  /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/i,
  /\b(?:[0-9a-f]{2}-){5}[0-9a-f]{2}\b/i,
  /(?<![a-p])[a-p]{32}(?![a-p])/,
  /(?<![0-9])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})(?![0-9])/
];

for (const file of files) {
  if (binaryExtensions.has(path.extname(file).toLowerCase())) continue;
  const content = fs.readFileSync(file, "utf8");
  if (hasSensitiveData(content)) {
    fail(`Olasi hassas veri bulundu: ${relative(file)}`);
  }
  // This exact packaged asset contains public registration boundaries, not routing targets.
  if (relative(file) !== "assets/public-suffix-data.js" && unapprovedPublicHosts(content).length > 0) {
    fail(`Onaylanmamis genel hedef adi bulundu: ${relative(file)}`);
  }
}

for (const required of [
  "LICENSE",
  "PRIVACY.md",
  "RESPONSIBLE_USE.md",
  "THIRD_PARTY_NOTICES.md",
  "helper/bin/BYEDPI_LICENSE.txt",
  "helper/bin/ciadpi.exe",
  "helper/bin/SelectiveAccessGateway.exe",
  "helper/bin/GATEWAY_SOURCE.md",
  "helper/bin/SelectiveAccessLanShare.exe",
  "helper/bin/LAN_SHARE_SOURCE.md",
  "helper/source/SelectiveAccessLanShare.cs",
  "helper/source/build-lan-share.cmd",
  "helper/share.cmd",
  "helper/source/SelectiveAccessGateway.cs",
  "helper/source/build-gateway.cmd",
  "helper/install.cmd",
  "helper/migrate-legacy.cmd",
  "helper/uninstall.cmd",
  "tests/helper-migration.test.cjs",
  "tests/popup.test.cjs",
  "scripts/build-store-zip.cjs",
  "README_TR.md",
  "i18n.js",
  "_locales/en/messages.json",
  "_locales/tr/messages.json"
]) {
  if (!fs.statSync(path.join(root, required), { throwIfNoEntry: false })?.isFile()) {
    fail(`Gerekli dosya eksik: ${required}`);
  }
}

const ciadpi = fs.readFileSync(path.join(root, "helper/bin/ciadpi.exe"));
const ciadpiHash = crypto.createHash("sha256").update(ciadpi).digest("hex").toUpperCase();
if (ciadpiHash !== "EB53CEEEB981CC6735AC24BB1E51E725280B86630E80FDF19DDC4EE4A5B54EF4") {
  fail("Yardimci ikili beklenen surumle eslesmiyor: helper/bin/ciadpi.exe");
}
const gateway = fs.readFileSync(path.join(root, "helper/bin/SelectiveAccessGateway.exe"));
const gatewayHash = crypto.createHash("sha256").update(gateway).digest("hex").toUpperCase();
if (gatewayHash !== "F22104A3873D86605E1A8997A845FDE3A419C1198191FF6DD7CF4C9F602A57F0") {
  fail("Yardimci ikili beklenen surumle eslesmiyor: helper/bin/SelectiveAccessGateway.exe");
}
const gatewaySourceRecord = fs.readFileSync(path.join(root, "helper/bin/GATEWAY_SOURCE.md"), "utf8");
if (!gatewaySourceRecord.includes(gatewayHash) ||
    !gatewaySourceRecord.includes("helper/source/SelectiveAccessGateway.cs")) {
  fail("On gecit kaynak, derleme veya hash kaydi eksik.");
}
const sourceRecord = fs.readFileSync(path.join(root, "helper/bin/SOURCE.md"), "utf8");
const lanShareHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, "helper/bin/SelectiveAccessLanShare.exe"))).digest("hex").toUpperCase();
if (lanShareHash !== "E2F16D5061DB65C6D1C4D7AEF1030158CC89FC4A8809685BD4D50D0C732383ED" ||
    !fs.readFileSync(path.join(root, "helper/bin/LAN_SHARE_SOURCE.md"), "utf8").includes(lanShareHash)) {
  fail("LAN sharing binary/build record mismatch.");
}
if (!sourceRecord.includes("v0.17.3") ||
    !sourceRecord.includes("70D2C94147193CB915F9C6EB5144B8D404DACBCFA90BDA2383B6B211AFAFA456") ||
    !sourceRecord.includes(ciadpiHash)) {
  fail("Yardimci ikili kaynak, arsiv veya hash kaydi eksik.");
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
if (manifest.permissions.includes("nativeMessaging")) fail("nativeMessaging izni bulunmamalidir.");
if (manifest.manifest_version !== 3) fail("Manifest V3 kullanilmalidir.");
if (manifest.default_locale !== "en") fail("Varsayilan eklenti dili Ingilizce olmalidir.");
for (const field of [manifest.name, manifest.short_name, manifest.description, manifest.action?.default_title]) {
  if (!/^__MSG_[A-Za-z0-9_]+__$/.test(field || "")) fail("Manifest metinleri chrome.i18n kullanmalidir.");
}

const englishMessages = JSON.parse(fs.readFileSync(path.join(root, "_locales/en/messages.json"), "utf8"));
const turkishMessages = JSON.parse(fs.readFileSync(path.join(root, "_locales/tr/messages.json"), "utf8"));
const englishKeys = Object.keys(englishMessages).sort();
const turkishKeys = Object.keys(turkishMessages).sort();
if (JSON.stringify(englishKeys) !== JSON.stringify(turkishKeys)) {
  fail("Ingilizce ve Turkce yerellestirme anahtarlari eslesmiyor.");
}
for (const [locale, messages] of [["en", englishMessages], ["tr", turkishMessages]]) {
  for (const [key, entry] of Object.entries(messages)) {
    if (!entry || typeof entry.message !== "string" || !entry.message.trim()) {
      fail(`Gecersiz yerellestirme mesaji: ${locale}/${key}`);
    }
    if (/\$\d+\$/.test(entry.message)) {
      fail(`Chrome tarafindan adlandirilmis degisken sanilabilecek bitisik parametre: ${locale}/${key}`);
    }
  }
}
for (const key of englishKeys) {
  const placeholders = (value) => [...value.matchAll(/\$(\d+)/g)].map((match) => match[1]).sort();
  if (JSON.stringify(placeholders(englishMessages[key].message)) !==
      JSON.stringify(placeholders(turkishMessages[key].message))) {
    fail(`Yerellestirme parametreleri eslesmiyor: ${key}`);
  }
}

const localizedSources = ["background.js", "popup.js", "popup-preview.js", "i18n.js", "popup.html"]
  .map((file) => fs.readFileSync(path.join(root, file), "utf8"))
  .join("\n");
const usedMessageKeys = new Set([
  ...[...localizedSources.matchAll(/\bt\(\s*["']([A-Za-z0-9_]+)["']/g)].map((match) => match[1]),
  ...[...localizedSources.matchAll(/data-i18n(?:-title|-aria-label)?=["']([A-Za-z0-9_]+)["']/g)]
    .map((match) => match[1]),
  ...[manifest.name, manifest.short_name, manifest.description, manifest.action.default_title]
    .map((value) => value.match(/^__MSG_([A-Za-z0-9_]+)__$/)?.[1])
    .filter(Boolean)
]);
for (const key of usedMessageKeys) {
  if (!englishMessages[key] || !turkishMessages[key]) fail(`Eksik yerellestirme anahtari: ${key}`);
}

const background = fs.readFileSync(path.join(root, "background.js"), "utf8");
if (/sendNativeMessage|cloudflare-dns\.com|syncDnsFallbackDomains/.test(background)) {
  fail("Arka plan kodu DNS koprusu veya alternatif DNS mantigi icermemelidir.");
}
if (/\beval\s*\(|\bnew\s+Function\b|importScripts\s*\(\s*["']https?:\/\//i.test(background)) {
  fail("Arka plan kodu uzaktan veya dinamik kod calistirmamalidir.");
}

for (const forbidden of [
  "helper/bin/dnsproxy.exe",
  "helper/bin/DNSPROXY_LICENSE.txt",
  "helper/source/dnsproxy-v0.84.1.tar.gz",
  "helper/native/SelectiveAccessDnsHost.cs",
  "helper/sync-dns.ps1",
  "helper/sync-dns.vbs",
  "helper/install.ps1",
  "helper/uninstall.ps1"
]) {
  if (fs.existsSync(path.join(root, forbidden))) fail(`Kaldirilmis DNS/PowerShell bileseni bulundu: ${forbidden}`);
}

for (const script of ["helper/install.cmd", "helper/uninstall.cmd"]) {
  const content = fs.readFileSync(path.join(root, script), "utf8");
  if (/powershell(?:\.exe)?/i.test(content)) fail(`${script} PowerShell cagirmamalidir.`);
  if (/schtasks|DnsPolicyConfig|NRPT|SelectiveAccessDns|\breg(?:\.exe)?\s+(?:add|delete)\b/i.test(content)) {
    fail(`${script} DNS, zamanlanmis gorev veya kayit defteri islemi yapmamalidir.`);
  }
}

const installer = fs.readFileSync(path.join(root, "helper/install.cmd"), "utf8");
const migration = fs.readFileSync(path.join(root, "helper/migrate-legacy.cmd"), "utf8");
if (/powershell(?:\.exe)?|\bnetsh(?:\.exe)?\b|\breg(?:\.exe)?\s+add\b/i.test(migration) ||
    /schtasks(?:\.exe)?\s+\/Create\b|sc(?:\.exe)?\s+create\b/i.test(migration)) {
  fail("Eski surum gecisi PowerShell, ag ayari veya yeni sistem bileseni olusturmamalidir.");
}
if (/\b(?:del|rmdir)(?:\.exe)?\s[^\r\n]*[?*]/i.test(migration) ||
    /reg(?:\.exe)?\s+delete\s+"(?:HKLM|HKEY_LOCAL_MACHINE)\\(?:SYSTEM|SOFTWARE)"/i.test(migration)) {
  fail("Eski surum gecisi joker veya genis kapsamli silme kullanmamalidir.");
}
for (const required of [
  "SelectiveAccessDns",
  "SelectiveAccessDnsSync",
  "com.ezerche.selective_access",
  "SelectiveAccess managed encrypted DNS",
  "SelectiveAccess managed fallback DNS",
  "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\Dnscache\\Parameters\\DnsPolicyConfig",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient\\DnsPolicyConfig",
  'reg.exe query "%~1" /s /f "%~2" /d /e',
  'reg.exe query "!FOUND_KEY!" /v Comment',
  'if "%LEGACY_NRPT_REMOVED%"=="1" ipconfig.exe /flushdns'
]) {
  if (!migration.includes(required)) fail(`Eski surum gecisi guvenlik kosulunu icermiyor: ${required}`);
}
for (const script of [installer, fs.readFileSync(path.join(root, "helper/uninstall.cmd"), "utf8")]) {
  const migrationCall = script.indexOf('call "%~dp0migrate-legacy.cmd"');
  const serviceMutation = script.search(/(?:call :RemoveService|sc\.exe create) "%(?:BACKEND|GATEWAY)_SERVICE%"/i);
  if (migrationCall < 0 || serviceMutation <= migrationCall) {
    fail("Kurulum ve kaldirma eski surum gecisini hizmet degisikliginden once calistirmalidir.");
  }
}

if (!/obj=\s*"NT AUTHORITY\\LocalService"/i.test(installer)) {
  fail("Yerel hizmet LocalService hesabi ile calismalidir.");
}
if (!/--port 1081/i.test(installer) ||
    !/depend= "%BACKEND_SERVICE%"/i.test(installer) ||
    !/127\.0\.0\.1:1080/i.test(installer)) {
  fail("Cozumleyici destekli on gecit ve DPI arka gecit ayrimi eksik.");
}
if (!/sc\.exe failure\b/i.test(installer) ||
    !/icacls\.exe/i.test(installer) ||
    !/:WaitForServicePort/i.test(installer)) {
  fail("Yerel hizmet kurtarma, ACL ve port dogrulamasi icermelidir.");
}
if ((installer.match(/--oob\s+1/gi) || []).length !== 1) {
  fail("Yerel hizmet parametrelerinde yinelenen --oob bulunmamalidir.");
}

for (const file of files.filter((item) => path.extname(item).toLowerCase() === ".md")) {
  if (/[A-Za-z]:\\/.test(fs.readFileSync(file, "utf8"))) {
    fail(`Kamuya acik belgede mutlak Windows yolu bulundu: ${relative(file)}`);
  }
}

const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
if (!readme.includes(`Current version: **${manifest.version}**`)) {
  fail(`README güncel manifest surumunu belirtmiyor: ${manifest.version}`);
}
const turkishReadme = fs.readFileSync(path.join(root, "README_TR.md"), "utf8");
if (!turkishReadme.includes(`Güncel sürüm: **${manifest.version}**`) ||
    !readme.includes("README_TR.md") || !turkishReadme.includes("README.md")) {
  fail("README dil baglantilari veya surumleri eslesmiyor.");
}

for (const document of ["README.md", "PRIVACY.md", "STORE_READINESS.md"]) {
  const content = fs.readFileSync(path.join(root, document), "utf8");
  for (const permission of manifest.permissions) {
    if (!content.includes(`\`${permission}\``)) {
      fail(`${document} manifest iznini aciklamiyor: ${permission}`);
    }
  }
  if (!/HTTP\/HTTPS\/WS\/WSS/i.test(content)) {
    fail(`${document} tum ag semalarini aciklamiyor.`);
  }
}

// Submission material must reference the release being uploaded, not a stale
// archive or an obsolete validation gate. Historical release notes are separate.
for (const document of ["STORE_LISTING.md", "STORE_READINESS.md", "STORE_SUBMISSION.md", "STORE_REVIEWER_GUIDE.md"]) {
  const content = fs.readFileSync(path.join(root, document), "utf8");
  if (!content.split(/\r?\n/)[0].includes(manifest.version)) fail(`Store document version mismatch: ${document}`);
  const uploads = [...content.matchAll(/\bautomatic-access-(\d+\.\d+\.\d+)\.zip\b/g)];
  if (!uploads.length || uploads.some((match) => match[1] !== manifest.version)) fail(`Stale store upload filename: ${document}`);
  if (/\d+\.\d+\.\d+-rc\.\d|Remaining release gate:|this development shell is not elevated|preview only|not yet published/i.test(content)) {
    fail(`Superseded submission status: ${document}`);
  }
}
const listing = fs.readFileSync(path.join(root, "STORE_LISTING.md"), "utf8");
for (const catalogue of [englishMessages, turkishMessages]) {
  const description = catalogue.extensionDescription.message;
  if (description.length > 132 || !listing.includes(description) || !listing.includes(catalogue.extensionName.message)) {
    fail("Store name/short description does not match packaged metadata.");
  }
}
const submission = fs.readFileSync(path.join(root, "STORE_SUBMISSION.md"), "utf8");
for (const permission of manifest.permissions) {
  if (!new RegExp(`^### ${permission}$`, "m").test(submission)) fail(`Missing store permission justification: ${permission}`);
}

for (const workflow of fs.readdirSync(path.join(root, ".github/workflows"))) {
  if (!/\.ya?ml$/i.test(workflow)) continue;
  const content = fs.readFileSync(path.join(root, ".github/workflows", workflow), "utf8");
  for (const match of content.matchAll(/uses:\s*[^\s@]+@([^\s#]+)/g)) {
    if (!/^[0-9a-f]{40}$/i.test(match[1])) {
      fail(`GitHub Actions degismez commit SHA kullanmiyor: ${workflow}`);
    }
  }
}

const ciWorkflow = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
if (!/permissions:\s*\r?\n\s+contents:\s*read/i.test(ciWorkflow) ||
    !/fetch-depth:\s*0/i.test(ciWorkflow) ||
    !/repository-audit\.cjs --history/i.test(ciWorkflow)) {
  fail("CI minimum izin, tam gecmis ve gecmis denetimi kullanmalidir.");
}

const uninstaller = fs.readFileSync(path.join(root, "helper/uninstall.cmd"), "utf8");
if (!/:RemoveService/i.test(uninstaller) ||
    !/if exist "%INSTALL_DIR%"/i.test(uninstaller) ||
    !/netstat\.exe/i.test(uninstaller)) {
  fail("Kaldirici hizmet, dosya ve port durumunu dogrulamalidir.");
}

const preview = fs.readFileSync(path.join(root, "popup-preview.js"), "utf8");
const popup = fs.readFileSync(path.join(root, "popup.js"), "utf8");

// The bundled Windows service listens on a port the extension cannot change,
// so nothing may reintroduce an editable field or trust a stored value. The
// popup prints the address as read-only text; a form control is tolerated only
// while it is disabled, so neither shape can regress into an editable one.
const proxyPortTag = popupHtml.match(/<([a-zA-Z]+)\b[^>]*\bid="proxyPort"[^>]*>/);
if (!proxyPortTag) {
  fail("Yerel gecit portu gostergesi popup.html icinde bulunamadi.");
}
if (["input", "select", "textarea"].includes(proxyPortTag[1].toLowerCase()) &&
    !/\bdisabled\b/.test(proxyPortTag[0])) {
  fail("Yerel gecit portu kullanici tarafindan degistirilebilir olmamalidir.");
}
if (/normalizePort/.test(background) ||
    /proxyPort:\s*(?:port|patch\.proxyPort|saved\.proxyPort|existing\.proxyPort)\b/
      .test(background)) {
  fail("Arka plan kodu kaydedilmis veya gonderilen bir gecit portuna guvenmemelidir.");
}
if (/proxyPort:\s*port\b/.test(popup)) {
  fail("Popup gecit portunu arka plana gondermemelidir.");
}

// The stored settings object is built field by field. Spreading the caller's
// patch would let it write keys it does not own, the debug log above all.
if (/\.\.\.patch\b/.test(background)) {
  fail("Ayar yazimi cagiranin gonderdigi alanlari oldugu gibi yaymamalidir.");
}

// pruneUnverifiedRoutes holds the route-health queue while it waits on the
// settings queue. That is only safe while the dependency runs one way: a task
// already inside queueSettingsMutation must never wait on the health queue, or
// the two deadlock and routing stops silently. No test can observe a deadlock
// that has not happened yet, so the shape is checked here instead.
const HEALTH_QUEUE_ENTRY_POINTS = Object.freeze([
  "queueRouteHealth",
  "markRouteProvisional",
  "confirmRoute",
  "recordProvisionalFailure",
  "pruneUnverifiedRoutes"
]);

// Reads the balanced argument list of every call to `name`, so the analysis
// looks at the callback actually handed to the queue rather than the whole
// function that happens to contain it.
function callArguments(source, name) {
  const calls = [];
  const pattern = new RegExp(`\\b${name}\\s*\\(`, "g");
  let match;
  while ((match = pattern.exec(source)) !== null) {
    let depth = 1;
    let index = match.index + match[0].length;
    while (index < source.length && depth > 0) {
      const character = source[index];
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      index += 1;
    }
    if (depth !== 0) return null;
    calls.push(source.slice(match.index + match[0].length, index - 1));
  }
  return calls;
}

function topLevelFunctionBodies(source) {
  const bodies = new Map();
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const declaration = /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(lines[index]);
    if (!declaration) continue;
    let end = index + 1;
    while (end < lines.length && lines[end] !== "}") end += 1;
    if (end >= lines.length) return null;
    bodies.set(declaration[1], lines.slice(index + 1, end).join("\n"));
    index = end;
  }
  return bodies;
}

const settingsQueueCallbacks = callArguments(background, "queueSettingsMutation");
const backgroundFunctions = topLevelFunctionBodies(background);
// A structural check that quietly stops matching is worse than none, so the
// analysis fails when it can no longer find what it reasons about.
if (!settingsQueueCallbacks || settingsQueueCallbacks.length < 2) {
  fail("Ayar kuyrugu geri cagrimlari cozumlenemedi; kilitlenme denetimi gecersiz.");
}
if (!backgroundFunctions || !backgroundFunctions.has("saveSettingsUnlocked")) {
  fail("Arka plan fonksiyon govdeleri cozumlenemedi; kilitlenme denetimi gecersiz.");
}

const reachableFromSettingsQueue = new Set(["saveSettingsUnlocked"]);
const pending = [...settingsQueueCallbacks, backgroundFunctions.get("saveSettingsUnlocked")];
while (pending.length > 0) {
  const body = pending.pop();
  for (const entryPoint of HEALTH_QUEUE_ENTRY_POINTS) {
    if (new RegExp(`\\b${entryPoint}\\s*\\(`).test(body)) {
      fail(`Ayar kuyrugu icinden saglik kuyruguna cagri var (${entryPoint}); kuyruklar kilitlenir.`);
    }
  }
  for (const [name, functionBody] of backgroundFunctions) {
    if (reachableFromSettingsQueue.has(name)) continue;
    if (!new RegExp(`\\b${name}\\s*\\(`).test(body)) continue;
    reachableFromSettingsQueue.add(name);
    pending.push(functionBody);
  }
}
// Every outbound request in the global status check is bounded, and bounded by
// what is left of the overall budget rather than a fresh full timeout.
if (!/Math\.min\(GLOBAL_CHECK_REQUEST_TIMEOUT_MS, remaining\)/.test(background) ||
    !/GLOBAL_CHECK_TOTAL_TIMEOUT_MS/.test(background)) {
  fail("Genel durum sorgusu istek ve toplam zaman asimini uygulamalidir.");
}

// popup-preview.js installs the preview chrome shim, including its message
// catalogue, so it has to run before i18n.js reads chrome.i18n.
const previewTagIndex = popupHtml.indexOf('src="popup-preview.js"');
const i18nTagIndex = popupHtml.indexOf('src="i18n.js"');
if (previewTagIndex < 0 || i18nTagIndex < 0 || previewTagIndex > i18nTagIndex) {
  fail("Onizleme betigi yerellestirmeden once yuklenmelidir.");
}
if (!/getMessage\s*\(/.test(preview) || !/__i18nReady/.test(preview)) {
  fail("Onizleme betigi gercek bir chrome.i18n karsiligi saglamalidir.");
}

const backgroundSchema = background.match(/schemaVersion:\s*(\d+)/)?.[1];
const popupSchema = popup.match(/EXPECTED_SCHEMA_VERSION\s*=\s*(\d+)/)?.[1];
if (!backgroundSchema || backgroundSchema !== popupSchema) {
  fail("Popup ve arka plan veri semasi birbiriyle uyusmuyor.");
}
// A stale preview schema renders the reload-required error instead of the popup.
const previewSchema = preview.match(/schemaVersion:\s*(\d+)/)?.[1];
if (previewSchema !== backgroundSchema) {
  fail("Onizleme verisi guncel veri semasini kullanmalidir.");
}

const storeBuilder = fs.readFileSync(path.join(root, "scripts/build-store-zip.cjs"), "utf8");
for (const required of ["popup-preview.js", "FORBIDDEN_IN_PACKAGE", "PACKAGED_FILES"]) {
  if (!storeBuilder.includes(required)) {
    fail(`Magaza paketleyici gerekli korumayi icermiyor: ${required}`);
  }
}
const storeBuilderCode = storeBuilder
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n");
if (/helper\/bin|\.exe"/.test(storeBuilderCode)) {
  fail("Magaza paketleyici yardimci ikili yolu icermemelidir.");
}

if (process.argv.includes("--history")) {
  let commits = [];
  try {
    commits = execFileSync("git", ["rev-list", "--all"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true
    }).trim().split(/\r?\n/).filter(Boolean);
  } catch {
    fail("Git gecmisi okunamadi.");
  }
  for (const commit of commits) {
    let content = "";
    try {
      content = execFileSync("git", [
        "grep", "-I", "-n", "-e", ".",
        commit, "--", ".", ":(exclude)helper/bin/*"
      ], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024
      });
    } catch (error) {
      if (error.status !== 1) fail(`Git gecmisi taranamadi: ${commit.slice(0, 12)}`);
    }
    // Older unit-test snapshots used this documented fictional proxy address.
    // Exempt it only within that exact fixture file; all other data stays checked.
    const legacyFixtureAddress = [192, 168, 50, 20].join(".");
    const audited = content.split("\n").map((line) =>
      line.startsWith(`${commit}:tests/background.test.cjs:`)
        ? line.replaceAll(legacyFixtureAddress, "fixture-address") : line).join("\n");
    const hostAudit = audited.split("\n").filter(line =>
      !line.startsWith(`${commit}:assets/public-suffix-data.js:`)).join("\n");
    if (unapprovedPublicHosts(hostAudit).length > 0 || hasSensitiveData(audited)) {
      fail(`Git gecmisinde kamuya acik olmamasi gereken veri bulundu: ${commit.slice(0, 12)}`);
    }
  }
  const messages = execFileSync("git", ["log", "--all", "--format=%B"], {
    cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024
  });
  // Public attribution trailers identify contributors, not routing targets.
  // Secret and machine-identifier checks still cover the complete messages.
  const messageProse = messages.split("\n").filter((line) =>
    !/^(?:Co-authored-by:|\S+\s+Generated with \[)/i.test(line)).join("\n");
  if (unapprovedPublicHosts(messageProse).length > 0 || hasSensitiveData(messages)) {
    fail("Git commit mesajlarinda kamuya acik olmamasi gereken veri bulundu.");
  }
}

process.stdout.write("Depo denetimi basarili.\n");
