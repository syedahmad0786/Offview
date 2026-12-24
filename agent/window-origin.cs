using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

// Which browser a window capture is for, and which of its windows. The browser is the process that started this
// helper's bridge: the helper's parent is the bridge (node), started by the Offview launcher, started by the
// browser directly or through cmd. Every parent must predate its child, so a reused process id never counts.
// Only Aside qualifies. Its window is then the one top-level browser window of that process at the requested
// bounds (and the handle the extension pinned, when it has one): never another process's window, and never one
// of two equal candidates.
static class WindowOrigin {
    public sealed class Proc { public int Pid, Parent; public string Name; public long Created; }
    public sealed class Window { public long Hwnd; public int Pid; public string Class; public bool Visible, Owned, Cloaked, Iconic, Bounds; }
    public const string Browser = "Aside";
    static readonly string[] Relays = { "node", "offview-host" };

    static bool Named(Proc p, string name) { return p != null && String.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase); }

    public static Proc Caller(int self, Func<int, Proc> lookup, out string code) {
        code = "origin_unknown";
        var child = lookup(self);
        if (child == null) return null;
        for (int hop = 0; hop < 4; hop++) {
            var parent = child.Parent > 0 && child.Parent != child.Pid ? lookup(child.Parent) : null;
            if (parent == null || parent.Created <= 0 || parent.Created > child.Created) return null;
            if (hop < Relays.Length) {
                if (!Named(parent, Relays[hop])) return null;
            } else if (hop == Relays.Length && Named(parent, "cmd")) {
            } else {
                code = Named(parent, Browser) ? null : "origin_not_aside";
                return parent;
            }
            child = parent;
        }
        return null;
    }

    public static string Pick(IList<Window> windows, int owner, long pin, out Window chosen) {
        chosen = null;
        int count = 0;
        foreach (var w in windows) {
            if (w.Pid != owner || w.Class != "Chrome_WidgetWin_1" || !w.Visible || w.Owned || w.Cloaked || w.Iconic || !w.Bounds) continue;
            if (pin != 0 && w.Hwnd != pin) continue;
            chosen = w;
            count++;
        }
        if (count == 1) return null;
        chosen = null;
        return count > 1 ? "ambiguous" : pin != 0 ? "pin_mismatch" : "no_match";
    }

    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetProp(IntPtr hwnd, string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr RemoveProp(IntPtr hwnd, string name);

    static IntPtr Parent(IntPtr popup, int browser) {
        int pid;
        if (popup == IntPtr.Zero || GetWindowThreadProcessId(popup, out pid) == 0 || pid != browser || !IsWindowVisible(popup)) return IntPtr.Zero;
        var parent = GetWindow(popup, 4);
        if (parent == IntPtr.Zero) return popup;
        return GetWindowThreadProcessId(parent, out pid) != 0 && pid == browser && GetWindow(parent, 4) == IntPtr.Zero ? parent : IntPtr.Zero;
    }

    public static bool Bound(IntPtr window, int browser, string proof) {
        Guid id;
        if (!Guid.TryParseExact(proof, "N", out id) || window == IntPtr.Zero) return false;
        var name = "Offview." + proof;
        var popup = GetProp(window, name);
        return popup != IntPtr.Zero && GetProp(popup, name + ".popup") == window && Parent(popup, browser) == window;
    }

    public static bool Bind(IntPtr popup, int browser, Action<string> ready) {
        var window = Parent(popup, browser);
        if (window == IntPtr.Zero) return false;
        string proof = Guid.NewGuid().ToString("N"), name = "Offview." + proof;
        if (!SetProp(popup, name + ".popup", window)) return false;
        try {
            if (!SetProp(window, name, popup) || !Bound(window, browser, proof)) return false;
            ready(proof);
            return true;
        } finally {
            RemoveProp(window, name);
            RemoveProp(popup, name + ".popup");
        }
    }

    [StructLayout(LayoutKind.Sequential)] struct Basic { public IntPtr ExitStatus, Peb, Affinity, Priority, Id, Parent; }
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref Basic info, int size, out int length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);

    public static Proc Lookup(int pid) {
        var handle = OpenProcess(0x1000, false, pid);
        if (handle == IntPtr.Zero) return null;
        try {
            var info = new Basic();
            int length, size = 1024;
            long created, exited, kernel, user;
            var name = new StringBuilder(size);
            if (NtQueryInformationProcess(handle, 0, ref info, Marshal.SizeOf(typeof(Basic)), out length) != 0 ||
                !GetProcessTimes(handle, out created, out exited, out kernel, out user) ||
                !QueryFullProcessImageName(handle, 0, name, ref size)) return null;
            return new Proc { Pid = pid, Parent = (int)info.Parent.ToInt64(), Created = created,
                Name = System.IO.Path.GetFileNameWithoutExtension(name.ToString()) };
        } finally { CloseHandle(handle); }
    }
}
