**English** | [Türkçe](README_TR.md)

# Automatic Access

Automatic Access is a browser extension for Edge and Chrome. Choose a working proxy once, then browse normally. When a supported connection error qualifies for recovery, the extension automatically learns the affected hostname and retries the failed main page through that proxy. Other sites stay direct. **Route now** is an optional manual override.

[Install for Chrome](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh) · [Install for Edge](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf) · [Manual installation](#manual-installation)

Current version: **4.19.7**. [Download on GitHub](https://github.com/EzerchE/selective-access/releases/latest). Add exact hostnames or choose site scope to include subdomains. See [release notes](RELEASE_NOTES.md).

**Windows helper 4.19.6** follows a changed IPv4 address on the selected Private network and subnet. Its gateway can use ordinary TLS for compatible routed destinations.

<img src="assets/store/screenshot-routing.png" alt="Automatic Access base interface: selective routing and proxy setup" width="620">

## Why this project matters

Access failures are often local or network-specific, but the usual response is to redirect every connection through a VPN, replace the device's DNS configuration, or apply one DPI compatibility profile broadly. That increases the amount of traffic affected by a workaround and can introduce unrelated latency, privacy, or compatibility problems.

Automatic Access takes a narrower approach: it observes supported connection failures in Edge and Chrome, verifies the origin without sending the full page address, learns the affected destination, and applies the selected hostname or site scope. Working connections remain on their normal path. This small blast radius is the project's main value: the workaround follows the confirmed failure instead of becoming the default route for the whole browser or system.

## How it works

```mermaid
flowchart LR
    A[Browser request] --> B{Hostname listed for routing?}
    B -->|Yes| F[PAC routes the matching destination]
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

## Routing and recovery

- A new automatic main-page route is saved only if the site answers through the selected proxy. If both connection paths fail, the list stays unchanged.
- A slow or failed connection does not necessarily indicate an access restriction. The extension checks eligible failures and bounds its retries. Depending on the error, it may check the origin root without cookies or the original path, query, or fragment.
- Routing defaults to exact hostnames. Under **Add site or domain**, choose **Include the root domain and all subdomains** for a broader route. Automatic subdomain coverage is a separate opt-in for newly learned sites. Shared registration boundaries and ignored destinations stay outside that scope.
- Eligible automatically learned HTTPS routes can return to direct access after successful checks. Manual routes and routes with WebSocket evidence are preserved. [Recovery tests and limits](tests/ROUTING_PERFORMANCE.md).

## Interface

The popup shows the current tab's route, its connection status, and actions to route, remove, or ignore a destination. The toolbar badge indicates when a site is being checked, routed, or experiencing a connection problem.

Open **Advanced** to manage the proxy or enable local debug logging. **Check updates** uses the browser's update mechanism for store installations and links to GitHub releases for unpacked installations.

## Installation

[Install for Chrome](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh) · [Install for Edge](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf)

The setup tab opens automatically after installation. Choose and save a working proxy there. On Windows, we recommend the project's open-source, ByeDPI-based local gateway. You can also use your own compatible proxy.

1. Download the `selective-access-helper` ZIP from the [latest stable release](https://github.com/EzerchE/selective-access/releases/latest#assets).
2. Extract the ZIP and run `helper/install.cmd` as administrator.
3. In the extension, choose **Bundled local gateway** and save.

The helper adds a local SOCKS5 endpoint, encrypted DNS for routed requests with system DNS fallback, automatic startup, and optional sharing on a trusted Private network. To remove it, run `helper/uninstall.cmd` as administrator.

### Manual installation

To load the extension from GitHub in Chrome:

1. Download `automatic-access-4.19.7.zip` from the [GitHub release](https://github.com/EzerchE/selective-access/releases/latest#assets) and extract it into a folder.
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

The bundled local gateway listens only on `127.0.0.1:1080`. First installation requires an explicit local/custom choice. Users who already operate a compatible proxy may instead select an unauthenticated SOCKS5, SOCKS4, HTTP, or HTTPS endpoint in Advanced settings; custom proxy details stay in `chrome.storage.local`, and the extension never sends direct traffic through that endpoint. For hostnames explicitly routed through the bundled helper, it prefers an authenticated encrypted-DNS answer and falls back to the next provider within a per-provider deadline, then to the existing system resolver only when encrypted resolution produces no usable address. A blocked provider therefore cannot consume the entire connection budget. Only public literal or DNS-resolved destination IPs are forwarded; private, loopback and link-local targets are rejected. For routed HTTPS destinations, the gateway can use ordinary outbound TCP after confirming TLS connectivity to the resolved address. Failed checks retain the ByeDPI backend on `127.0.0.1:1081`. The browser validates the destination certificate on either path. Both Windows services run under the restricted `LocalService` account with automatic startup, dependency ordering, and controlled restart policies. Normal, unrouted traffic keeps the device's existing DNS and direct path. If the gateway is still starting, routed main pages are retried briefly with a fixed limit. The installer:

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
node scripts/repository-audit.cjs --history
node scripts/build-store-zip.cjs
```

`scripts/build-store-zip.cjs` writes the Chrome Web Store archive to `dist/`, containing only the extension runtime files and icon assets. It removes the development-only preview script from the packaged popup and refuses to write an archive that reaches a helper binary, test, development script, or repository document.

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
