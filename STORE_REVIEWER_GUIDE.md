# Reviewer test instructions — 4.19.9

Upload: automatic-access-4.19.9.zip. No product account, subscription, credential or license key is required. A working proxy is needed to test traffic routing; no developer-operated public test proxy is provided.

## Copy-ready reviewer instructions

1. Install in a fresh desktop browser profile. The switch starts ON; setup explains that routing remains inactive until the user chooses a proxy. Closing setup does not install native software or silently choose an endpoint.
2. To review without native installation, select Custom proxy and an unauthenticated SOCKS5, SOCKS4, HTTP or HTTPS endpoint under your control. Save its server/port. Saved means configuration accepted, not connectivity verified; the first routed request tests it. No helper or administrator permission is needed for this path.
3. Use authorized test destinations and your controlled proxy's log. On one target select Route now. Wait for the check to finish, then reload after the route appears. Only that exact listed hostname should use the proxy; an unrelated hostname and an unlisted subdomain remain DIRECT. Ignore keeps the target/subdomains direct and prevents relearning. Remove only deletes the current route.
4. To exercise learning, make an authorized target fail directly with a supported DNS/connection error while keeping it reachable through the proxy. Observe bounded detection/retry. Main-page learning can add a conventional www alias. Whole-site learning requires the separate opt-in setting. Generic cancellations or content-blocker errors alone must not learn unrelated sites. Restore the test environment afterward.
5. Watch toolbar/popup status. A completed tab clears an old slow warning. A pending routed resource identifies its hostname in that tab. Main-document success must not hide a failed resource/socket handshake; recovery matches hostname and request type. Another tab's success must not clear this warning. Navigation clears obsolete context.
6. Switch OFF and verify this extension's proxy setting is cleared. With no proxy configured, setup remains required. A competing extension's proxy control is reported rather than successful application.
7. Global status measurements occur only after clicking Check global status. A resource diagnostic checks the hostname shown in its card. Do not submit private service names. Enable debug, reproduce an authorized failure, inspect/clear its bounded local metadata. Paths, queries, cookies, credentials and payloads must not appear.
8. Use Test notification. Operating-system settings may hide an accepted notification. Permission refusal is handled, and the popup remains an alternative explanation.
9. Optional Windows path: download/extract the complete helper archive from the latest release. Run helper/install.cmd as administrator. Select Bundled local gateway and Check again. A healthy loopback endpoint returns HTTP 204 and setup can finish. This native installation is separate from, and excluded from, the store ZIP.
10. Optional LAN path: on the helper host run helper/share.cmd, choose ON and approve elevation. Only eligible trusted Private IPv4 Ethernet/Wi-Fi networks with an enabled firewall are accepted. Another same-subnet computer selects Custom proxy → SOCKS5 with the displayed host and port 1082; it needs no local helper. Keep the host running. OFF removes the dedicated relay/rule while retaining the loopback helper. Public/Domain/mixed profiles are refused; profile/address changes close the relay connections. The stable helper resumes sharing on the original trusted binding. Automatic rebinding after an IPv4 address change is available in the separate 4.19.4 helper preview. OFF/uninstall prevents automatic resumption. Do not configure router port forwarding.
11. To remove the helper, switch the extension off or select another proxy, then run helper/uninstall.cmd as administrator. Removing the extension alone does not remove Windows services. If the folder was deleted, download/extract the helper again to obtain the uninstaller. Independently chosen proxies are not installed or removed by the extension.

## Automatic learning during an outage

With a configured proxy and a fresh test hostname, simulate a failed direct request while the browser still reports online and the proxy also cannot reach the origin. The hostname should remain out of the routed list, with no automatic reload. Restore the proxy path while keeping the direct test failure. The next qualifying navigation should add the hostname and retry. Use controlled infrastructure.

## Resource-block diagnostic

In a controlled page that finishes loading, block a first-party script and trigger another request for the same path with a different query string. There should be no filter notice. Block a second distinct resource from the same site within ten seconds. The affected tab’s popup should show a resource-block notice with no reload action. The toolbar badge and proxy route list should be unaffected. Navigate again to clear the notice.

## Site scope

Add a controlled HTTPS domain or URL using Add site or domain. Compare an exact route with a route covering the registered domain and its subdomains. Verify a separate registered domain and ignored hosts still use direct access. Then enable the optional automatic site scope and trigger a supported connection failure on a different, previously unlisted test site. The setting should add the registered site scope only when learning succeeds.

## Manual route verification

Stop the configured test proxy and try to add an unlisted test site using Route now or Add site or domain. The popup should show a warning, the route should stay out of the list and the extension should neither reload nor retry. Restore the proxy and explicitly try again. The route should be saved after the destination responds.

## Proxy outage and update controls

In an authorized test environment, use a directly reachable test hostname with an automatically learned document route. Stop the test proxy and reload. On an eligible connection failure, the browser should try direct access. An unlisted target remains direct. A manually selected route or a known WebSocket route retains its proxy choice.

The installed version is visible in the popup header. If a store installation’s update check is limited or fails, it offers the browser’s Extensions page for manual checking.

## Automatic recovery checks

For a controlled automatic HTTPS document route older than 15 minutes, finish loading the page through the selected proxy, then make direct HTTPS access available in your authorized test environment. After completed-page activity, two credential-free origin-root requests should use the short exact-host DIRECT lease. Only that checked hostname can be removed; unchecked aliases and manual routes remain. A failed/403 check retains the route. Repeat activity inside 15 minutes must not repeat the check, including after a service-worker restart. Socket-only routes and mixed-socket hosts must not be removed using HTTP-root evidence. A new resource error or user setting during the check must veto removal. No page reload or Globalping request should occur.

## Publisher notes

Tests require authorized infrastructure. See [LAN validation](tests/LAN_VALIDATION.md) and [resolver measurements](tests/GATEWAY_PERFORMANCE.md) for test coverage and limits.

Project/helper downloads: https://github.com/EzerchE/selective-access/releases/latest
