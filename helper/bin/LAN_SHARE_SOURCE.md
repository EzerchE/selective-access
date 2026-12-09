# Optional LAN sharing build record

- Source: helper/source/SelectiveAccessLanShare.cs
- Build: helper/source/build-lan-share.cmd (Windows .NET Framework 4.x)
- SHA-256: E2F16D5061DB65C6D1C4D7AEF1030158CC89FC4A8809685BD4D50D0C732383ED
- License: repository root LICENSE (MIT)

This separate LocalService relay exposes SOCKS5 only on one explicitly selected RFC1918 Ethernet/Wi-Fi interface, port 1082. Its firewall rule is limited to the selected subnet on both sides, executable, service, TCP port, Private profile and no edge traversal. Application peer checks repeat the subnet and private-address restrictions. Public/Domain/mixed profiles, disabled firewalls and excluded firewall interfaces are refused. An interface/profile change cancels the listener and active connections, not the service supervisor. The enabled service follows a unique replacement address on the selected Private Windows network, adapter and subnet. It waits without listening when those checks fail. Explicit OFF removes it. The LAN relay forwards through the loopback gateway. Sharing starts OFF after installation or update. The controller changes only this project's dedicated service/rule. No traffic is logged.
