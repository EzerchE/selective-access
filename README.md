**English** | [Türkçe](README_TR.md)

# Automatic Access

Automatic Access is a browser extension for Edge and Chrome. Choose a working proxy once, then browse normally. When a supported connection error qualifies for recovery, the extension automatically learns the affected hostname and retries the failed main page through that proxy. Other sites stay direct. **Route now** is an optional manual override.

[Install for Chrome](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh) · [Install for Edge](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf) · [Manual installation](#manual-installation)

Current version: **4.19.5**. Add exact hostnames or choose site scope to include subdomains. See [release notes](RELEASE_NOTES.md).

An enabled LAN share resumes on the selected Private network and subnet after restart. The helper follows a new IPv4 address on that network, and Status shows the address clients should use. After a helper update, select ON once to enable sharing.

Store preparation: [localized listing](STORE_LISTING.md), [application fields and data disclosures](STORE_SUBMISSION.md), [reviewer instructions](STORE_REVIEWER_GUIDE.md), and [verification/account steps](STORE_READINESS.md). The runtime upload is automatic-access-4.19.5.zip; the helper and store-materials ZIPs are separate. Preparing these files is not a store submission or approval.

<img src="assets/store/screenshot-routing.png" alt="Automatic Access base interface: selective routing and proxy setup" width="620">

The toolbar's question mark means a connection warning, not a disabled switch. A completed tab clears its old slow-loading warning. If a routed page resource still fails, the popup identifies its hostname, even when the main document loads. A successful connection clears only that tab's matching hostname/request type; a main-page response cannot mask a pending socket or resource failure. Requests observed before their route was installed and results from an older navigation do not become new-route failures. Normal direct traffic and learning thresholds are unchanged.

For 4.18.2, reload/update the extension. The bundled helper is unchanged from 4.18.1; an existing 4.18.1 helper does not need reinstalling for these diagnostic fixes.

## Why this project matters

Access failures are often local or network-specific, but the usual response is to redirect every connection through a VPN, replace the device's DNS configuration, or apply one DPI compatibility profile broadly. That increases the amount of traffic affected by a workaround and can introduce unrelated latency, privacy, or compatibility problems.

Automatic Access takes a narrower approach: it observes supported connection failures in Edge and Chrome, verifies the origin without sending the full page address, learns the exact hostname, and changes routing only for that hostname. Working connections remain on their normal path. This small blast radius is the project's main value: the workaround follows the confirmed failure instead of becoming the default route for the whole browser or system.

## How it works

```mermaid
flowchart LR
    A[Browser request] --> B{Hostname listed for routing?}
    B -->|Yes| F[PAC routes this exact hostname]
    B -->|No| C{Direct connection works?}
    C -->|Yes| D[Keep the connection direct]
    C -->|Supported failure| E[Verify the sanitized origin]
    E -->|Reachable| D
    E -->|Still unavailable| G[Learn the exact hostname automatically]
    G --> J[Retry the failed main page once]
    J --> F
    F --> H[Configured proxy]
```

The extension is the decision layer; the local helper is the transport layer. The extension never sends normal traffic to the helper and the helper cannot see decrypted HTTPS content.

## How it differs

| Approach | Typical scope | What it changes | Automatic failure-based selection |
| --- | --- | --- | --- |
| **Automatic Access** | Automatically learned or manually selected hostnames in Edge and Chrome | Narrow PAC routing through the configured proxy | Yes, with thresholds and a sanitized direct-origin check |
| **Traditional VPN** | Usually all device or selected-app traffic | Network route and often the visible exit IP/location | No; traffic follows the VPN policy whether the target needs it or not |
| **Custom DNS / encrypted DNS** | Name resolution for many or all domains | Which resolver answers DNS queries | No; DNS alone cannot repair transport-level DPI interference |
| **Standalone ByeDPI** | Traffic manually sent to its local proxy or covered by external configuration | Packet-level connection behavior | Own host filters and conditional methods are available; browser detection/UI depends on configuration |

Automatic Access does not replace these tools in every scenario. A VPN is appropriate when a different exit network is required; custom DNS is useful for resolver privacy or resolver failures; and standalone ByeDPI offers lower-level manual control. This project is aimed at the narrower case where normal browsing should remain untouched and only confirmed failing browser destinations need a local compatibility route.

## Core behavior

- Connections that work normally remain direct.
- Error thresholds depend on the failure class; a DNS failure can qualify after one observation and a bounded origin check.
- Main pages and external frames affected by DNS resolution errors can be learned. Repeated certificate-authority failures may also trigger a selective retry, but certificate validation is never bypassed.
- A failed main page is learned and retried after a failed sanitized origin probe. Repeated top-level connection resets, closes, timeouts or transport-protocol errors can also trigger a provisional proxy route even when that small probe answers; a successful navigation clears the failure evidence. A slow page without an actual network error remains direct.
- If the browser tab remains loading unusually long without a network error, the extension reports a slow-page diagnosis and offers the optional global status check without changing the route.
- Once a page is routed, dependencies initiated by that page that fail DNS resolution or time out can also be learned after a failed direct-origin probe; unrelated pages cannot cause this broader dependency handling.
- Verification does not repeat the full address. User information, path, query, and fragment are removed, and only the origin root is tested without cookies.
- Checks are isolated by domain. A slow target does not block other domains, and no more than three validations run concurrently.
- During main-target recovery, late page dependencies are collected in a bounded settling window even if the main document has already completed. A limited additional reload may be attempted without creating a reload loop.
- Protocol failures use bounded origin checks. On an already routed page, repeated generic WebSocket failures can create a provisional dependency route; HTTP success does not confirm WebSocket success.
- Local gateway setup attempts are time-bounded. A loopback-only health check distinguishes a stopped local helper from a destination that remains unreachable through a working gateway, preventing misleading setup warnings and pointless reloads. Successful pages keep a stable proxy configuration while their remaining resources load.
- If a first direct connection remains pending for twelve seconds, the toolbar badge and one auto-dismissing notification explain that detection is still in progress. The message disappears when the page completes or Chrome reports an error; it does not route or learn the hostname by itself.
- By default, routes match exact hostnames and automatically learned main pages can include their conventional `www` alias. Under **Add site or domain**, enter a hostname or URL and select **Include the root domain and all subdomains** for a site-wide route. Enable **Include subdomains when automatically learning a new site** to do this for future qualifying main-page failures. Shared public suffixes cannot be routed as a single site. Ignored hosts stay direct. Add services on separately registered domains individually.
- Direct-origin probes are bounded to 2.5 seconds, or 1.5 seconds after Chrome has already reported a DNS-resolution failure. A routed page's dependency DNS failure and threshold-confirmed WebSocket failure do not repeat an unrelated HTTP-root probe. These routes remain provisional and subject to the existing recovery rules.
- PAC application is awaited before recovery. Main-page reload hand-off is therefore 250 ms instead of 1.5 seconds, while dependency discoveries settle for 500 ms so simultaneous failures are batched. A newly learned route receives a 60-second grace period before direct recovery can remove it, preventing concurrent failures from immediately undoing the route.
- Global status polling uses its full bounded time budget, allowing slow measurements to finish instead of ending early at a fixed poll count. When a user-requested multi-continent check finds a likely general outage, the removed route is not automatically relearned by the still-failing tab for fifteen minutes; the result remains visible while the temporary hold expires naturally.
- The local gateway remains stable during long-running idle sessions.
- Learned rules apply only to the exact hostname that produced the error.
- A newly learned automatic route is provisional until the same request type that triggered learning succeeds through the gateway. Main-page HTTP success therefore cannot confirm a WebSocket route. An unconfirmed route that fails three separate matching navigations is removed after a full day of observation; gateway failures and recovery reloads are excluded, and `www` shares one health record with the apex domain.
- When a healthy local gateway cannot reach a target on an automatically learned route, the extension performs one bounded direct-path trial. A matching direct success removes the automatic route; failure restores it. A ten-minute cooldown prevents route/reload loops.
- Routes explicitly selected by the user are never removed by automatic direct recovery. Routes created by older versions have no trustworthy provenance and are conservatively treated the same way until the user removes or re-adds them.
- Private, local, and link-local IPv4/IPv6 addresses are excluded from routing.
- Learned and ignored domains are stored only in `chrome.storage.local`.
- The extension and helper do not change the browser, adapter, system, or router DNS configuration.
- The toolbar icon stays unobstructed after a successful direct connection. It shows a blue `↗` when the local gateway is used, cyan `+` for a newly learned route, amber `?` while an issue is being checked, red `!` for an access or gateway failure, and gray `×` when disabled. These compact marks reflect both the main-page result and routed dependencies used by the tab.

The bundled local gateway is not a VPN and does not change your public exit IP or country. A user-selected remote proxy may change the exit IP and location. Use it only for targets you are authorized to access and in accordance with applicable rules.

## Faster first access and direct-access recovery

Definitive main-navigation DNS failures do not repeat the failed origin check. Route retries have no fixed 250ms wait after PAC application; other supported main-page checks are capped at one second. Browser/OS time before the initial error remains outside the extension's control. Learning thresholds and certificate validation are unchanged.

After a routed HTTPS main page finishes loading, an automatic route at least 15 minutes old can be checked at most once per 15 minutes. Two fresh credential-free HTTPS root responses must succeed under an exact-host DIRECT lease lasting at most three seconds. Only the checked hostname is removed; unchecked aliases remain routed. Checks cause no page refresh or external global measurement. Concurrent user changes take priority.

Manual, HTTP-only, embedded/API-only, socket-specific and observed mixed-socket routes are preserved. A failed or denied check, or a resource error during the check, keeps the route. During the short check, new connections to that listed hostname can temporarily go direct; unlisted hosts and other proxy routes retain their paths. The interval survives worker restart. See [validation and limits](tests/ROUTING_PERFORMANCE.md).

## Interface

The popup is built around the tab it was opened over. One card names that host, says what is happening to it, and offers the single action that applies: route it, remove it, or stop ignoring it. A diagnosis card appears underneath only while that tab actually has an issue.

Both target lists share one segmented control, so a long routed list never pushes the ignored list off screen. Row actions are icon buttons that carry their own accessible names: the slashed circle moves a target to the ignored list, the cross removes it for now, and the arrow restores an ignored target.

Everything outside that daily loop sits in a single collapsed **Advanced** section: gateway selection, the installed version, recovery actions, and debug logging. Users may select the project's bundled local SOCKS5 gateway or their own unauthenticated SOCKS5, SOCKS4, HTTP, or HTTPS proxy. The selected proxy serves automatically learned and manually selected hostnames. Other traffic remains direct.

On a fresh installation the extension switch is on, but routing and automatic learning remain safely idle until the user explicitly selects either the bundled local gateway or a custom proxy. A one-time setup tab and a browser notification make this requirement visible without requiring the user to discover the popup. The setup screen and Advanced settings distinguish an unconfigured proxy, a running bundled gateway, a missing/stopped bundled gateway, a saved custom proxy, and a Chrome proxy-control conflict. A successful local health check explicitly says setup is complete and offers to close the tab; install and removal instructions remain visible beside the bundled option. Custom endpoints are honestly marked as saved but verified only by their first routed connection. If onboarding is dismissed, the first meaningful main-page connection failure shows one more setup reminder; subsequent reminders are limited by a six-hour cooldown.

The footer links to the source repository. Store installations can check for updates through the browser; unpacked installations link to GitHub releases. A built-in **Reload extension** action recovers an unpacked update when Chrome briefly keeps an older service worker, without removing the extension or losing its local lists.

The popup follows the browser light or dark theme. Every control draws a keyboard focus ring, the on/off switch carries an accessible name, and status messages are announced through a live region.

## Installation

[Install for Chrome](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh) · [Install for Edge](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf)

The setup tab opens automatically after installation. Choose and save a working proxy there. On Windows, we recommend the project's open-source, ByeDPI-based local gateway. You can also use your own compatible proxy.

1. Download the `selective-access-helper` ZIP from the [latest stable release](https://github.com/EzerchE/selective-access/releases/latest#assets).
2. Extract the ZIP and run `helper/install.cmd` as administrator.
3. In the extension, choose **Bundled local gateway** and save.

The helper adds a local SOCKS5 endpoint, encrypted DNS for routed requests with system DNS fallback, automatic startup, and optional sharing on a trusted Private network. To remove it, run `helper/uninstall.cmd` as administrator.

### Manual installation

To load the extension from GitHub in Chrome:

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode**, select **Load unpacked**, and choose the project folder.
4. In the setup tab, choose and save your proxy. If you choose the bundled Windows gateway, first right-click `helper/install.cmd` and select **Run as administrator**. If the setup tab was closed, open the proxy settings under **Advanced** in the extension popup.

Administrator permission is required only to install or remove the Windows service. Reloading the extension or changing its settings does not start PowerShell, a command window, or a UAC prompt.

## Local network sharing

Sharing is optional and **OFF after every helper install/update**. The normal local gateway remains at 127.0.0.1:1080.

1. On the host computer, install/update the matching Windows helper with helper/install.cmd as administrator.
2. Double-click helper/share.cmd. Choose **1 — ON** and approve Windows administrator access. If multiple eligible Ethernet/Wi-Fi interfaces exist, choose one.
3. Read the displayed SOCKS5 server address and port **1082**. Use **3 — Status** to see them again.
4. On another computer, open extension Advanced → Custom proxy → SOCKS5, enter that server address and port 1082, then agree/save. This client needs no Windows helper or administrator permission.
5. To stop sharing, run helper/share.cmd and choose **2 — OFF**. This removes only the dedicated LAN service/firewall rule; local browsing through port 1080 continues. Run helper/uninstall.cmd as administrator to remove all project helper services.

Only RFC1918 IPv4 on an active Ethernet/Wi-Fi interface is eligible. The Windows profile must be Private, its firewall enabled with no excluded interfaces; Public, Domain and mixed profiles are refused. Both firewall and application checks limit clients to the selected interface's exact subnet. IPv6 and wildcard listeners are not used. The relay closes old connections before following a new address in the same selected Private network and subnet. Other networks and ambiguous addresses leave it waiting. Use Status to find the current address. Re-enable sharing after a helper update.

Use this only on a trusted LAN: any device in the permitted subnet can use the unauthenticated SOCKS5 proxy. LAN SOCKS transport is unencrypted; HTTPS/WSS content remains end-to-end encrypted. Do not port-forward 1082 on your router. NAT that rewrites an external source as a local client cannot be distinguished by subnet checks alone. Guest-Wi-Fi/client isolation may prevent clients from connecting. A stable host address (for example a router DHCP reservation) avoids reconfiguration.

The Chrome extension cannot change Windows services/firewall settings itself; the host's share.cmd menu is the on/off control. It never weakens firewall profiles or changes DNS settings.

The sharing controller enables the service SID before starting the relay, so Windows can match its service-scoped firewall rule. If an older preview works on the host but not on a second device, update the host helper and enable sharing again. Keep the firewall enabled; the client does not need a reinstall.

The bundled gateway combines concurrent encrypted-DNS lookups for the same routed hostname. Successful answers stay only in process memory for their remaining DNS lifetime, capped at 30 seconds; failures are not cached. It tries the last successful existing resolver first, avoiding repeated waits for an unavailable resolver across new dependency names. Network changes clear this state. This optimization applies only to routed connections; it does not change ordinary traffic, system DNS, learning thresholds or hostname matching. The browser's initial direct attempt remains dependent on the network's response time.


To route a site you choose even when a content filter returns a completed block page, open the extension on that page, select **Route now**, then reload with **Ctrl+F5**. This changes routing only for that hostname. The extension does not automatically treat every HTTP error or filter page as an access restriction. Device-level security software may still filter proxy traffic; certificate validation remains enabled.

## Updating

Chrome Web Store and Edge Add-ons installations update through the browser. To update an unpacked Chrome installation:

1. Update the repository files.
2. Select **Reload extension** in the popup's Advanced section, or use the reload icon on the extension card at `chrome://extensions`.
3. If the contents of `helper/` changed, run `helper/install.cmd` again as administrator. The installer safely removes obsolete project-owned network components before updating the current service.

## Uninstalling

1. Remove the extension from Edge or Chrome.
2. If you installed the bundled Windows gateway, run `helper/uninstall.cmd` as administrator. Removing the browser extension alone does not remove Windows services. If you use your own proxy, this step is unnecessary.

To keep the extension and only remove the helper, turn the switch off or save another proxy first. If you deleted the extracted project folder, download and extract the current GitHub source/helper package again to obtain the uninstaller. Do not manually delete service files.

The uninstaller removes only this project's local components. It does not change adapter DNS or other network settings, and it reports an error instead of success when removal cannot be verified.

## Permissions

- `webRequest` and HTTP/HTTPS/WS/WSS access: detect supported connection errors and successful main-page responses.
- `proxy`: apply PAC routing only to learned domains, using either the bundled local gateway or the user-selected custom proxy.
- `storage`: keep settings, learned and ignored domains, and optional diagnostic records on the device.
- `activeTab`: show the active tab's domain and associate user actions with that tab.
- `notifications`: report newly learned targets and user-requested status-check results.
- `scripting`: retry only an automatically learned external iframe without reloading the top-level page.

The extension does not execute remote JavaScript, collect page content, decrypt HTTPS, or install a private certificate.

## Local helper

The bundled local gateway listens only on `127.0.0.1:1080`. First installation requires an explicit local/custom choice. Users who already operate a compatible proxy may instead select an unauthenticated SOCKS5, SOCKS4, HTTP, or HTTPS endpoint in Advanced settings; custom proxy details stay in `chrome.storage.local`, and the extension never sends direct traffic through that endpoint. For hostnames explicitly routed through the bundled helper, it prefers an authenticated encrypted-DNS answer and falls back to the next provider within a per-provider deadline, then to the existing system resolver only when encrypted resolution produces no usable address. A blocked provider therefore cannot consume the entire connection budget. Only public literal or DNS-resolved destination IPs are forwarded; private, loopback and link-local targets are rejected. Resolved IP addresses are passed to the ByeDPI backend on `127.0.0.1:1081`; TLS validation remains end-to-end between Chrome and the destination and is never disabled. Both Windows services run under the restricted `LocalService` account with automatic startup, dependency ordering, and controlled restart policies. Normal, unrouted traffic keeps the device's existing DNS and direct path. If the gateway is still starting, routed main pages are retried briefly with a fixed limit. The installer:

- verifies both bundled binaries' SHA-256 values before and after copying them;
- restricts the installation directory to SYSTEM, administrators, and the service account;
- never creates DNS/NRPT rules, registry entries, or scheduled tasks;
- removes only precisely identified remnants created by obsolete DNS-based releases, then verifies their removal before continuing.

Source, build, version, hash, and license information is recorded in `helper/bin/SOURCE.md`, `helper/bin/GATEWAY_SOURCE.md`, and `THIRD_PARTY_NOTICES.md`.

## Diagnostics and global status checks

Debug logging is disabled by default. When enabled, the most recent 150 limited events remain on the device and are written in batches. Records do not contain full URLs, queries, cookies, form data, or page content.

**Check global status** is bounded: each request is limited to what is left of the overall budget, including reading its response body, so a provider that stops responding ends the check instead of leaving it pending. It runs only when the user selects the button. The checked domain is then sent to the [Globalping](https://globalping.io) API; no automatic external measurement is performed.
When multiple external probes confirm that a target is unavailable, any matching learned route is removed instead of repeatedly sending an offline target through the local gateway.

## Privacy and security

- There is no developer telemetry, analytics server, advertising, or affiliate code.
- Browsing data is not sold or used for advertising.
- Disabling the main switch clears the Chrome proxy setting.
- The extension does not override a proxy controlled by another extension or administrator.
- If Chrome accepts a notification but it is not visible, operating-system notification and do-not-disturb settings still apply.

Details: `PRIVACY.md`, `SECURITY.md`, and `RESPONSIBLE_USE.md`.

## Development checks

```text
node --check background.js
node --check i18n.js
node --check popup-preview.js
node --check popup.js
node tests/background.test.cjs
node tests/popup.test.cjs
node tests/helper-migration.test.cjs
node scripts/repository-audit.cjs
node scripts/repository-audit.cjs --history
node scripts/build-store-zip.cjs
```

`scripts/build-store-zip.cjs` writes the Chrome Web Store archive to `dist/`, containing only the runtime files and distribution documents. It removes the development-only preview script from the packaged popup and refuses to write an archive that reaches a helper binary, test, development script, or repository document.

The audit checks permission/documentation alignment, sensitive data, public target names, prohibited DNS/PowerShell behavior, constrained legacy migration, binary hashes, the service account, dynamic code use, localization completeness, and Git history.

## Limitations

- The extension covers traffic in the Edge or Chrome profile where it is installed.
- It cannot repair a real server outage or loss of internet connectivity.
- The local compatibility profile may need updates as network behavior changes.
- The source is not customized for a specific user, device, network, or real target list.

## License

Original project code is licensed under the MIT License. Bundled third-party components remain subject to their own licenses.

<p align="center">
  <a href="https://buymeacoffee.com/ezerche">
    <img src="assets/support-button.svg" alt="Buy me a coffee" width="220">
  </a>
</p>

## Privacy and store submission

See [Privacy and data use](PRIVACY.md), [Türkçe gizlilik](PRIVACY_TR.md), [store listing and reviewer instructions](STORE_LISTING.md), and [verified preparation status](STORE_READINESS.md). Target hostnames reach the selected proxy, and the bundled helper uses encrypted DNS providers. Unencrypted HTTP traffic is readable by a proxy operator; HTTPS stays end-to-end encrypted. The extension has no developer telemetry or remote executable code. Optional support links open only after a click.
