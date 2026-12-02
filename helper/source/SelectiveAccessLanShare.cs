using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using System.Threading.Tasks;

// Optional relay. The established loopback gateway and backend stay unchanged.
internal static class SelectiveAccessLanShare
{
    internal const string Name = "SelectiveAccessLanGateway";
    internal const string RuleName = "Selective Access Private LAN SOCKS5";
    internal const int Port = 1082;
    private static readonly CancellationTokenSource Stop = new CancellationTokenSource();
    private static readonly SemaphoreSlim Slots = new SemaphoreSlim(64);
    private static IntPtr StatusHandle;
    private static MainDelegate ServiceEntry = ServiceMain;
    private static ControlDelegate ControlEntry = ServiceControl;
    private static Binding Selected;

    internal sealed class Binding {
        internal IPAddress Address;
        internal IPAddress Mask;
        internal string InterfaceId;
        internal Guid NetworkId;
        internal string Description;
        internal string Subnet {
            get {
                byte[] a = Address.GetAddressBytes(), m = Mask.GetAddressBytes();
                byte[] n = new byte[4];
                for (int i = 0; i < 4; i++) n[i] = (byte)(a[i] & m[i]);
                return new IPAddress(n) + "/" + Prefix(Mask);
            }
        }
    }

    public static int Main(string[] args) {
        bool elevatedWindow = args.Length == 2 && args[1] == "--elevated";
        if (elevatedWindow) args = new string[] { args[0] };
        try {
            if ((args.Length == 4 || args.Length == 5) && args[0] == "--service") {
                Selected = ParseBinding(args[1], args[2], args[3]);
                if (args.Length == 5) Selected.NetworkId = Guid.Parse(args[4]);
                Entry[] table = { new Entry { Name = Name, Main = ServiceEntry }, new Entry() };
                return StartServiceCtrlDispatcher(table) ? 0 : Marshal.GetLastWin32Error();
            }
            if (args.Length == 1 && args[0] == "--status") return ShowStatus();
            if (args.Length != 1 || (args[0] != "--on" && args[0] != "--off")) {
                Console.WriteLine("Usage: --on | --off | --status"); return 1;
            }
            string installed = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "SelectiveAccess", "SelectiveAccessLanShare.exe");
            if (args[0] == "--on" && !String.Equals(installed, Process.GetCurrentProcess().MainModule.FileName, StringComparison.OrdinalIgnoreCase)) {
                throw new InvalidOperationException("Run helper/install.cmd first, then helper/share.cmd.");
            }
            if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) {
                string launcher = args[0] == "--on" ? installed : Process.GetCurrentProcess().MainModule.FileName;
                using (Process p = Process.Start(new ProcessStartInfo(launcher, args[0] + " --elevated") { UseShellExecute = true, Verb = "runas" })) {
                    p.WaitForExit();
                    if (p.ExitCode == 0) ShowStatus();
                    return p.ExitCode;
                }
            }
            if (args[0] == "--off") { Disable(); Console.WriteLine("LAN sharing is OFF. Local gateway is unchanged."); return 0; }
            Enable(installed);
            return 0;
        } catch (Exception e) { Console.Error.WriteLine("LAN sharing: " + e.Message); return 1; }
        finally { if (elevatedWindow) { Console.WriteLine("Press Enter / Devam icin Enter"); Console.ReadLine(); } }
    }

    internal static int Prefix(IPAddress mask) {
        if (mask == null || mask.AddressFamily != AddressFamily.InterNetwork) return -1;
        int bits = 0; bool zero = false;
        foreach (byte b in mask.GetAddressBytes()) for (int i = 7; i >= 0; i--) {
            if ((b & (1 << i)) != 0) { if (zero) return -1; bits++; } else zero = true;
        }
        return bits;
    }

    internal static bool PrivateV4(IPAddress ip) {
        if (ip == null || ip.AddressFamily != AddressFamily.InterNetwork) return false;
        byte[] b = ip.GetAddressBytes();
        return b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168);
    }

    internal static Binding ParseBinding(string ip, string mask, string id) {
        IPAddress a, m;
        if (!IPAddress.TryParse(ip, out a) || !PrivateV4(a) || !IPAddress.TryParse(mask, out m) || Prefix(m) < 8 || Prefix(m) > 30) throw new InvalidOperationException("A private IPv4 address and a contiguous /8 to /30 subnet are required.");
        Guid parsed;
        if (!Guid.TryParse(id, out parsed)) throw new InvalidOperationException("Invalid interface identifier.");
        return new Binding { Address = a, Mask = m, InterfaceId = parsed.ToString() };
    }

    internal static bool PermittedPeer(IPAddress peer, Binding binding) {
        if (!PrivateV4(peer)) return false;
        byte[] p = peer.GetAddressBytes(), a = binding.Address.GetAddressBytes(), m = binding.Mask.GetAddressBytes();
        if (Prefix(binding.Mask) < 8 || Prefix(binding.Mask) > 30) return false;
        bool network = true, broadcast = true;
        for (int i = 0; i < 4; i++) {
            if ((p[i] & m[i]) != (a[i] & m[i])) return false;
            if ((p[i] & ~m[i]) != 0) network = false;
            if ((p[i] | m[i]) != 255) broadcast = false;
        }
        return !network && !broadcast;
    }

    private static List<Binding> Interfaces() {
        List<Binding> result = new List<Binding>();
        foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces()) {
            if (nic.OperationalStatus != OperationalStatus.Up || (nic.NetworkInterfaceType != NetworkInterfaceType.Ethernet && nic.NetworkInterfaceType != NetworkInterfaceType.Wireless80211)) continue;
            foreach (UnicastIPAddressInformation u in nic.GetIPProperties().UnicastAddresses) {
                if (!PrivateV4(u.Address) || Prefix(u.IPv4Mask) < 8 || Prefix(u.IPv4Mask) > 30) continue;
                Binding b = ParseBinding(u.Address.ToString(), u.IPv4Mask.ToString(), nic.Id);
                b.Description = nic.Name; result.Add(b);
            }
        }
        return result;
    }

    private static bool PrivateFirewall() {
        object policy = null;
        try {
            policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2"));
            dynamic firewall = policy;
            // Mixed Public/Private and Domain networks are refused deliberately.
            if ((int)firewall.CurrentProfileTypes != 2 || !(bool)firewall.FirewallEnabled[2]) return false;
            object excluded = firewall.ExcludedInterfaces[2];
            Array interfaces = excluded as Array;
            return interfaces == null || interfaces.Length == 0;
        } catch { return false; }
        finally { if (policy != null && Marshal.IsComObject(policy)) Marshal.FinalReleaseComObject(policy); }
    }

    internal static Guid PrivateNetworkId(string adapterId) {
        try {
            var manager = (INetworkListManager)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("DCB00C01-570F-4A9B-8D69-199FDBA5723B")));
            var connections = manager.GetNetworkConnections();
            Guid expectedAdapter = Guid.Parse(adapterId), selected = Guid.Empty;
            INetworkConnection connection;
            uint fetched;
            while (true) {
                int result = connections.Next(1, out connection, out fetched);
                if (result == 1 && fetched == 0) return selected;
                if (result != 0 || fetched != 1) return Guid.Empty;
                Guid adapter;
                connection.GetAdapterId(out adapter);
                if (adapter != expectedAdapter || !connection.IsConnected()) continue;
                var network = connection.GetNetwork();
                if (network.GetCategory() != 1) return Guid.Empty;
                Guid candidate;
                network.GetNetworkId(out candidate);
                if (selected != Guid.Empty && candidate != selected) return Guid.Empty;
                selected = candidate;
            }
        } catch (COMException) { return Guid.Empty; }
        catch (InvalidCastException) { return Guid.Empty; }
    }

    // Only used slots are invoked. The preceding members preserve the Windows COM vtable layout.
    [ComImport, Guid("DCB00000-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface INetworkListManager {
        void GetNetworks();
        void GetNetwork();
        IEnumNetworkConnections GetNetworkConnections();
    }
    [ComImport, Guid("DCB00006-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface IEnumNetworkConnections {
        void NewEnum();
        [PreserveSig] int Next(uint count, out INetworkConnection connection, out uint fetched);
    }
    [ComImport, Guid("DCB00005-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface INetworkConnection {
        INetwork GetNetwork();
        void IsConnectedToInternet();
        [return: MarshalAs(UnmanagedType.VariantBool)] bool IsConnected();
        void GetConnectivity();
        void GetConnectionId();
        void GetAdapterId(out Guid adapter);
    }
    [ComImport, Guid("DCB00002-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface INetwork {
        void GetName();
        void SetName();
        void GetDescription();
        void SetDescription();
        void GetNetworkId(out Guid network);
        void GetDomainType();
        void GetNetworkConnections();
        void GetTimeCreatedAndConnected();
        void IsConnectedToInternet();
        void IsConnected();
        void GetConnectivity();
        int GetCategory();
    }

    internal static Binding SelectBinding(Binding selected, IEnumerable<Binding> addresses, Guid currentNetwork) {
        bool canFollowAddress = selected.NetworkId != Guid.Empty && selected.NetworkId == currentNetwork;
        if (selected.NetworkId != Guid.Empty && !canFollowAddress) return null;
        Binding replacement = null;
        bool ambiguous = false;
        foreach (Binding current in addresses) {
            if (current.InterfaceId != selected.InterfaceId || current.Subnet != selected.Subnet ||
                !PermittedPeer(current.Address, selected)) continue;
            if (current.Address.Equals(selected.Address)) return current;
            if (!canFollowAddress) continue;
            if (replacement != null && !replacement.Address.Equals(current.Address)) ambiguous = true;
            replacement = current;
        }
        return ambiguous ? null : replacement;
    }

    private static Binding CurrentBinding(Binding selected) {
        if (!PrivateFirewall()) return null;
        Guid network = selected.NetworkId == Guid.Empty ? Guid.Empty : PrivateNetworkId(selected.InterfaceId);
        return SelectBinding(selected, Interfaces(), network);
    }

    private static int Command(string program, string arguments, bool required) {
        using (Process p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, program), arguments) { UseShellExecute = false, CreateNoWindow = true })) {
            if (!p.WaitForExit(30000)) { try { p.Kill(); } catch { } throw new IOException(program + " timed out."); }
            if (required && p.ExitCode != 0) throw new IOException(program + " failed; exit " + p.ExitCode);
            return p.ExitCode;
        }
    }

    private static bool ServiceExists() {
        foreach (ServiceController s in ServiceController.GetServices()) using (s) { if (s.ServiceName == Name) return true; }
        return false;
    }

    internal static void StopAndWait(Action stop, Action waitForStopped) {
        try { stop(); }
        catch (InvalidOperationException e) {
            // The relay can finish while SCM is processing STOP. Error 1062
            // then means it is already stopped; 1061 can mean STOP_PENDING.
            var native = e.InnerException as System.ComponentModel.Win32Exception;
            if (native == null || (native.NativeErrorCode != 1061 && native.NativeErrorCode != 1062)) throw;
        }
        waitForStopped(); // Still verify STOPPED; never ignore denial or timeout.
    }

    private static void Disable() {
        // Remove only the exact project rule; never disable/reset the firewall.
        int ruleResult = Command("netsh.exe", "advfirewall firewall delete rule name=\"" + RuleName + "\"", false);
        if (ServiceExists()) {
            using (ServiceController service = new ServiceController(Name)) {
                if (service.Status != ServiceControllerStatus.Stopped) StopAndWait(service.Stop, delegate { service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(15)); });
            }
            Command("sc.exe", "delete " + Name, true);
            for (int i = 0; i < 100 && ServiceExists(); i++) Thread.Sleep(100);
            if (ServiceExists()) throw new IOException("LAN service removal could not be verified.");
        }
        // netsh returns 1 when no rule matched; verify absence through the COM API.
        object policy = null;
        try {
            policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2")); dynamic fw = policy;
            foreach (dynamic rule in fw.Rules) if ((string)rule.Name == RuleName) throw new IOException("LAN firewall rule removal could not be verified (exit " + ruleResult + ").");
        } finally { if (policy != null && Marshal.IsComObject(policy)) Marshal.FinalReleaseComObject(policy); }
    }

    private static void Enable(string installed) {
        if (!PrivateFirewall()) throw new InvalidOperationException("Only a Private Windows network with its firewall enabled is supported. Public, Domain and mixed profiles are refused.");
        using (ServiceController gateway = new ServiceController("SelectiveAccessGateway")) if (gateway.Status != ServiceControllerStatus.Running) throw new InvalidOperationException("Start/install the local gateway first.");
        List<Binding> choices = Interfaces();
        if (choices.Count == 0) throw new InvalidOperationException("No eligible private Ethernet/Wi-Fi IPv4 interface found.");
        int index = 0;
        if (choices.Count > 1) {
            for (int i = 0; i < choices.Count; i++) Console.WriteLine((i+1) + ": " + choices[i].Description + "  " + choices[i].Address + "  " + choices[i].Subnet);
            Console.Write("Choose interface / Ag arabirimi: ");
            if (!int.TryParse(Console.ReadLine(), out index) || index < 1 || index > choices.Count) throw new InvalidOperationException("No interface selected.");
            index--;
        }
        Binding selected = choices[index];
        if (!PermittedPeer(selected.Address, selected)) throw new InvalidOperationException("The selected address is a network/broadcast address.");
        selected.NetworkId = PrivateNetworkId(selected.InterfaceId);
        if (selected.NetworkId == Guid.Empty) throw new InvalidOperationException("Windows could not identify the selected Private network.");
        Disable();
        try {
            Command("sc.exe", "create " + Name + " binPath= \"\\\"" + installed + "\\\" --service " + selected.Address + " " + selected.Mask + " " + selected.InterfaceId + " " + selected.NetworkId + "\" start= auto depend= SelectiveAccessGateway obj= \"NT AUTHORITY\\LocalService\"", true);
            // Service-scoped firewall rules require a service SID in the process
            // token. Configure it before the first start, keeping LocalService.
            Command("sc.exe", "sidtype " + Name + " unrestricted", true);
            Command("sc.exe", "failure " + Name + " reset= 86400 actions= restart/5000/restart/15000/restart/60000", true);
            Command("sc.exe", "failureflag " + Name + " 1", true);
            Command("netsh.exe", FirewallArguments(selected, installed), true);
            Command("sc.exe", "start " + Name, true);
            using (ServiceController service = new ServiceController(Name)) service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(10));
            Console.WriteLine("LAN sharing ON / Paylasim ACIK: SOCKS5 " + selected.Address + ":" + Port);
            Console.WriteLine("Allowed subnet / Izinli alt ag: " + selected.Subnet);
            Console.WriteLine("Other computers: Extension > Custom proxy > SOCKS5, server " + selected.Address + ", port " + Port);
            Console.WriteLine("Use only on a trusted private LAN. Do not forward the port on your router.");
        } catch { try { Disable(); } catch { } throw; }
    }

    internal static string FirewallArguments(Binding selected, string installed) {
        string localScope = selected.NetworkId == Guid.Empty ? selected.Address.ToString() : selected.Subnet;
        return "advfirewall firewall add rule name=\"" + RuleName + "\" dir=in action=allow protocol=TCP localip=" + localScope + " localport=" + Port + " remoteip=" + selected.Subnet + " profile=private program=\"" + installed + "\" service=" + Name + " edge=no enable=yes";
    }

    private static int ShowStatus() {
        if (!ServiceExists()) { Console.WriteLine("LAN sharing OFF / Paylasim KAPALI"); return 0; }
        using (ServiceController service = new ServiceController(Name)) Console.WriteLine("LAN service: " + service.Status);
        Console.WriteLine("Private firewall eligible: " + PrivateFirewall());
        string image = Convert.ToString(Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\" + Name, "ImagePath", ""));
        var binding = System.Text.RegularExpressions.Regex.Match(image, @"--service ([0-9.]+) ([0-9.]+) ([a-fA-F0-9-]+)(?: ([a-fA-F0-9-]+))?$");
        if (binding.Success) {
            Binding selected = ParseBinding(binding.Groups[1].Value, binding.Groups[2].Value, binding.Groups[3].Value);
            if (binding.Groups[4].Success) selected.NetworkId = Guid.Parse(binding.Groups[4].Value);
            Binding current = CurrentBinding(selected);
            if (current != null) Console.WriteLine("Client / Istemci: SOCKS5 server=" + current.Address + " port=" + Port);
            else Console.WriteLine("Waiting safely for the selected Private network. / Secili Ozel ag guvenle bekleniyor.");
        }
        return 0;
    }

    private static void ServiceMain(int argc, IntPtr argv) {
        StatusHandle = RegisterServiceCtrlHandler(Name, ControlEntry);
        if (StatusHandle == IntPtr.Zero) return;
        Report(2, 0);
        try { RunAsync().GetAwaiter().GetResult(); Report(1, 0); }
        catch { Report(1, 1); }
    }
    private static void ServiceControl(uint code) { if (code == 1 || code == 5) { Report(3, 0); Stop.Cancel(); } }
    private static void Report(uint state, uint error) {
        Status s = new Status { Type = 0x10, State = state, Controls = state == 4 ? 5u : 0u, Error = error, Wait = state == 2 || state == 3 ? 3000u : 0u };
        SetServiceStatus(StatusHandle, ref s);
    }

    private static Task RunAsync() {
        // Running means the sharing supervisor is available; the listener is
        // created only while the originally selected Private binding is safe.
        Report(4, 0);
        return RunWhenEligibleAsync(() => CurrentBinding(Selected), ServeAsync, Stop.Token);
    }

    internal static async Task RunWhenEligibleAsync(Func<Binding> eligible,
        Func<Binding, CancellationToken, Task> serve, CancellationToken stop, int pollMs = 2000) {
        try {
            while (!stop.IsCancellationRequested) {
                Binding binding = eligible();
                if (binding != null) {
                    using (CancellationTokenSource session = CancellationTokenSource.CreateLinkedTokenSource(stop))
                    using (Timer monitor = new Timer(delegate {
                        if (!SameAddress(binding, eligible())) {
                            try { session.Cancel(); } catch (ObjectDisposedException) { }
                        }
                    }, null, pollMs, pollMs)) {
                        try { await serve(binding, session.Token).ConfigureAwait(false); }
                        catch (OperationCanceledException) { if (!session.IsCancellationRequested) throw; }
                        catch (SocketException) { /* Binding may vanish between check and listen; retry safely. */ }
                    }
                }
                await Task.Delay(pollMs, stop).ConfigureAwait(false);
            }
        } catch (OperationCanceledException) { if (!stop.IsCancellationRequested) throw; }
    }

    private static bool SameAddress(Binding binding, Binding current) {
        return current != null && binding.Address.Equals(current.Address);
    }

    private static async Task ServeAsync(Binding binding, CancellationToken token) {
        token.ThrowIfCancellationRequested();
        if (!SameAddress(binding, CurrentBinding(Selected))) return;
        TcpListener listener = new TcpListener(binding.Address, Port); listener.Start(64);
        using (token.Register(delegate { listener.Stop(); })) {
            try {
                while (!token.IsCancellationRequested) {
                    TcpClient client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                    if (!SameAddress(binding, CurrentBinding(Selected)) || !PermittedPeer(((IPEndPoint)client.Client.RemoteEndPoint).Address, binding) || !Slots.Wait(0)) { client.Close(); continue; }
                    Task ignored = RelayAsync(client, token).ContinueWith(delegate { Slots.Release(); });
                }
            } catch (ObjectDisposedException) { if (!token.IsCancellationRequested) throw; }
            catch (SocketException) { if (!token.IsCancellationRequested) throw; }
            finally { listener.Stop(); }
        }
    }

    internal static async Task RelayAsync(TcpClient client, CancellationToken token, int backendPort = 1080) {
        using (client)
        using (TcpClient backend = new TcpClient())
        using (token.Register(delegate { client.Close(); backend.Close(); })) {
            try {
                client.NoDelay = true; backend.NoDelay = true;
                // Initial SOCKS greeting and connect are bounded; idle clients
                // cannot consume every slot indefinitely without a greeting.
                using (CancellationTokenSource setup = CancellationTokenSource.CreateLinkedTokenSource(token)) {
                    setup.CancelAfter(5000);
                    using (setup.Token.Register(delegate { client.Close(); })) {
                        byte[] greeting = new byte[2]; int offset = 0;
                        NetworkStream input = client.GetStream();
                        while (offset < 2) { int n = await input.ReadAsync(greeting, offset, 2-offset, setup.Token).ConfigureAwait(false); if (n == 0) return; offset += n; }
                        if (greeting[0] != 5 || greeting[1] == 0) return;
                        byte[] methods = new byte[greeting[1]]; offset = 0;
                        while (offset < methods.Length) { int n = await input.ReadAsync(methods, offset, methods.Length-offset, setup.Token).ConfigureAwait(false); if (n == 0) return; offset += n; }
                        if (Array.IndexOf(methods, (byte)0) < 0) { await input.WriteAsync(new byte[] {5,255}, 0, 2, setup.Token).ConfigureAwait(false); return; }
                        Task connect = backend.ConnectAsync(IPAddress.Loopback, backendPort);
                        if (await Task.WhenAny(connect, Task.Delay(3000, setup.Token)).ConfigureAwait(false) != connect) return;
                        await connect.ConfigureAwait(false);
                        await backend.GetStream().WriteAsync(greeting, 0, greeting.Length, setup.Token).ConfigureAwait(false);
                        await backend.GetStream().WriteAsync(methods, 0, methods.Length, setup.Token).ConfigureAwait(false);
                    }
                }
                Task a = client.GetStream().CopyToAsync(backend.GetStream(), 16384, token);
                Task b = backend.GetStream().CopyToAsync(client.GetStream(), 16384, token);
                await Task.WhenAny(a, b).ConfigureAwait(false);
            } catch (Exception) { /* No URLs, traffic or client identifiers are logged. */ }
        }
    }

    private delegate void MainDelegate(int argc, IntPtr argv);
    private delegate void ControlDelegate(uint code);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] private struct Entry { public string Name; public MainDelegate Main; }
    [StructLayout(LayoutKind.Sequential)] private struct Status { public uint Type, State, Controls, Error, SpecificError, Checkpoint, Wait; }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool StartServiceCtrlDispatcher([In] Entry[] table);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern IntPtr RegisterServiceCtrlHandler(string name, ControlDelegate handler);
    [DllImport("advapi32.dll", SetLastError=true)] private static extern bool SetServiceStatus(IntPtr handle, ref Status status);
}
