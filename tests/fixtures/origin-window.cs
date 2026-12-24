using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Linq;
using System.Text;
using System.Threading;

// Synthetic browser windows for the window-origin kit (tests/fixtures/window-origin-kit.mjs). Compiled under the
// names Aside.exe, chrome.exe, msedge.exe and offview-host.exe so the helper sees those process names. Windows are
// of class Chrome_WidgetWin_1, never activated and kept at the bottom of the z-order; nothing takes focus.
//   --windows L T W H [L T W H ...] [--run FILE64 ARGS64]  open windows at physical pixels, print "ready" with each
//       window's handle and DIP bounds, and, with --run, start that command (env OFFVIEW_KIT_WINDOWS lists the windows)
//       and exit when it does; without --run, exit when stdin closes
//   --spawn FILE ARGS...   start FILE with inherited stdio and return its exit code (the launcher's place in the chain)
//   --ctl min|restore|close HWND, --ctl move HWND DX   change a fixture window without activating it
//   --ctl dip HWND, --ctl fg 0   print a window's DIP bounds, or the foreground window (to show focus never moved)
class OriginWindow {
    delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct WndClass {
        public uint style; public WndProc proc; public int clsExtra, wndExtra; public IntPtr instance, icon, cursor, background;
        public string menu, name;
    }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int size; public Rect display, work; public int flags; }
    [StructLayout(LayoutKind.Sequential)] struct Paint { public IntPtr dc; public bool erase; public Rect rc; public bool restore, update;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] reserved; }
    [StructLayout(LayoutKind.Sequential)] struct Msg { public IntPtr hwnd; public uint message; public IntPtr w, l; public uint time; public int x, y; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClass(ref WndClass c);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(int ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect r);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(int thread, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern int GetMessage(out Msg m, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref Msg m);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Msg m);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr SetTimer(IntPtr hwnd, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32.dll")] static extern bool InvalidateRect(IntPtr hwnd, IntPtr rect, bool erase);
    [DllImport("user32.dll")] static extern IntPtr BeginPaint(IntPtr hwnd, out Paint p);
    [DllImport("user32.dll")] static extern bool EndPaint(IntPtr hwnd, ref Paint p);
    [DllImport("user32.dll")] static extern int FillRect(IntPtr dc, ref Rect r, IntPtr brush);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect r);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, int flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("gdi32.dll")] static extern IntPtr CreateSolidBrush(int color);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("kernel32.dll")] static extern int GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    static readonly WndProc proc = Proc;
    static int tick;
    static IntPtr Proc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l) {
        if (msg == 0x0113) { tick++; InvalidateRect(hwnd, IntPtr.Zero, false); return IntPtr.Zero; }
        if (msg == 0x000F) {
            Paint p;
            var dc = BeginPaint(hwnd, out p);
            Rect r;
            GetClientRect(hwnd, out r);
            var brush = CreateSolidBrush((tick * 40) & 0xff | (((int)hwnd.ToInt64() * 97) & 0xff) << 8 | 0x40 << 16);
            FillRect(dc, ref r, brush);
            DeleteObject(brush);
            EndPaint(hwnd, ref p);
            return IntPtr.Zero;
        }
        if (msg == 0x0010) { DestroyWindow(hwnd); return IntPtr.Zero; }
        if (msg == 0x0021) return new IntPtr(3);
        return DefWindowProc(hwnd, msg, w, l);
    }

    static string Dip(IntPtr hwnd) {
        Rect r;
        var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        uint dx, dy, primary = GetDpiForSystem();
        var monitor = MonitorFromWindow(hwnd, 2);
        if (!GetWindowRect(hwnd, out r) || !GetMonitorInfo(monitor, ref info) || GetDpiForMonitor(monitor, 0, out dx, out dy) != 0) return "?";
        return String.Join(",", new[] { WindowBounds.ToDip(r.left, info.display.left, dx, primary), WindowBounds.ToDip(r.top, info.display.top, dy, primary),
            (r.right - r.left) * 96.0 / dx, (r.bottom - r.top) * 96.0 / dy }.Select(v => ((int)Math.Round(v)).ToString()));
    }

    static string Text(string b64) { return Encoding.UTF8.GetString(Convert.FromBase64String(b64)); }

    static int Main(string[] args) {
        SetProcessDpiAwarenessContext((IntPtr)(-4));
        if (args.Length >= 2 && args[0] == "--spawn") {
            var start = new ProcessStartInfo(args[1], String.Join(" ", args.Skip(2).Select(a => "\"" + a + "\""))) { UseShellExecute = false };
            using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
        }
        if (args.Length >= 3 && args[0] == "--ctl") {
            var hwnd = new IntPtr(Int64.Parse(args[2]));
            if (args[1] == "min") { ShowWindow(hwnd, 7); return 0; }
            if (args[1] == "dip") { Console.WriteLine(Dip(hwnd)); return 0; }
            if (args[1] == "fg") { Console.WriteLine(GetForegroundWindow().ToInt64()); return 0; }
            if (args[1] == "restore") { ShowWindow(hwnd, 4); return SetWindowPos(hwnd, new IntPtr(1), 0, 0, 0, 0, 0x13) ? 0 : 1; }
            if (args[1] == "close") return PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero) ? 0 : 1;
            if (args[1] == "move") {
                Rect r;
                GetWindowRect(hwnd, out r);
                return SetWindowPos(hwnd, IntPtr.Zero, r.left + Int32.Parse(args[3]), r.top, 0, 0, 0x15) ? 0 : 1;
            }
            return 2;
        }
        if (args.Length < 5 || args[0] != "--windows") return 2;
        var module = Marshal.GetHINSTANCE(typeof(OriginWindow).Module);
        var cls = new WndClass { proc = proc, name = "Chrome_WidgetWin_1", instance = module };
        if (RegisterClass(ref cls) == 0) return 3;
        var windows = new List<IntPtr>();
        int i = 1;
        for (; i + 3 < args.Length && args[i] != "--run"; i += 4) {
            // WS_EX_NOACTIVATE: a plain top-level window, shown without activation at the bottom of the z-order
            var hwnd = CreateWindowEx(0x08000000, "Chrome_WidgetWin_1", "Offview origin fixture", 0x00CF0000,
                Int32.Parse(args[i]), Int32.Parse(args[i + 1]), Int32.Parse(args[i + 2]), Int32.Parse(args[i + 3]), IntPtr.Zero, IntPtr.Zero, module, IntPtr.Zero);
            if (hwnd == IntPtr.Zero) return 4;
            ShowWindow(hwnd, 4);
            SetWindowPos(hwnd, new IntPtr(1), 0, 0, 0, 0, 0x13);
            SetTimer(hwnd, new IntPtr(1), 100, IntPtr.Zero);
            windows.Add(hwnd);
        }
        if (windows.Count == 3) {
            var popup = CreateWindowEx(0x08000000, "Chrome_WidgetWin_1", "Offview popup fixture", 0x80000000,
                260, 200, 180, 120, windows[1], IntPtr.Zero, module, IntPtr.Zero);
            if (popup == IntPtr.Zero) return 4;
            ShowWindow(popup, 4);
            SetWindowPos(popup, new IntPtr(1), 0, 0, 0, 0, 0x13);
            windows.Add(popup);
        }
        var listed = String.Join(";", windows.Select(h => h.ToInt64() + ":" + Dip(h)));
        Console.Out.WriteLine("ready " + Process.GetCurrentProcess().Id + " " + listed);
        Console.Out.Flush();
        int thread = GetCurrentThreadId(), code = 0;
        if (i + 2 < args.Length && args[i] == "--run") {
            var start = new ProcessStartInfo(Text(args[i + 1]), Text(args[i + 2])) { UseShellExecute = false };
            start.EnvironmentVariables["OFFVIEW_KIT_WINDOWS"] = listed;
            var child = Process.Start(start);
            new Thread(() => { child.WaitForExit(); code = child.ExitCode; PostThreadMessage(thread, 0x0012, IntPtr.Zero, IntPtr.Zero); }) { IsBackground = true }.Start();
        } else {
            new Thread(() => { try { while (Console.ReadLine() != null) {} } catch (Exception) {} PostThreadMessage(thread, 0x0012, IntPtr.Zero, IntPtr.Zero); }) { IsBackground = true }.Start();
        }
        Msg m;
        while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref m); DispatchMessage(ref m); }
        return code;
    }
}
