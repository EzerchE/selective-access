# Selective Access Gateway build record

- Source: `helper/source/SelectiveAccessGateway.cs`
- Build command: `helper/source/build-gateway.cmd`
- Target: Windows .NET Framework 4.6 or later, x64-compatible AnyCPU executable; live validation used a current Windows runtime
- SHA-256: `F22104A3873D86605E1A8997A845FDE3A419C1198191FF6DD7CF4C9F602A57F0`
- License: repository root `LICENSE` (MIT)

The gateway listens only on `127.0.0.1:1080`, prefers authenticated encrypted DNS for routed hostnames and gives each provider an independent deadline before system fallback. The gateway forwards only public destination IPs. For a routed hostname on port 443, a short certificate-validated TLS check can select an ordinary outbound connection from the gateway. Failed checks retain the ByeDPI backend. The browser negotiates its own TLS connection on either path. The gateway shares checks by hostname and IP in memory, caches success for 30 seconds and failure for 10 seconds, and clears both on network changes. Literal and DNS-resolved private, loopback, link-local and reserved destinations remain rejected. The optional LAN relay is a separate binary documented in LAN_SHARE_SOURCE.md.

Concurrent lookups for the same routed hostname share one operation. Positive answers are retained only in bounded process memory for at most 30 seconds, the shortest record TTL minus HTTP Age if shorter; missing/zero TTL and failed answers are not cached. Network address changes clear cached/pending answers and provider preference. Target-connection failure invalidates the cached hostname. The last successful existing encrypted-DNS provider is tried first for subsequent uncached names. Each caller keeps its own cancellation budget.
