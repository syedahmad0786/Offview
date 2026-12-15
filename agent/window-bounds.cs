using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

static class WindowBounds {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int size; public Rect display, work; public int flags; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, int flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr hwnd, out Rect box);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int key, out int value, int bytes);

    public static double ToDip(int pixel, int monitorOrigin, uint dpi, uint primaryDpi) {
        double originDip = monitorOrigin * 96.0 / (monitorOrigin > 0 ? primaryDpi : dpi);
        return originDip + (pixel - monitorOrigin) * 96.0 / dpi;
    }

    public static bool Matches(IntPtr hwnd, int[] bounds) {
        var monitor = MonitorFromWindow(hwnd, 2);
        var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        Rect r;
        uint dx, dy, primary = GetDpiForSystem();
        if (!GetWindowRect(hwnd, out r) || !GetMonitorInfo(monitor, ref info) ||
            GetDpiForMonitor(monitor, 0, out dx, out dy) != 0 || dx == 0 || dy == 0 || primary == 0) return false;
        return Math.Abs(ToDip(r.left, info.display.left, dx, primary) - bounds[0]) <= 12 &&
            Math.Abs(ToDip(r.top, info.display.top, dy, primary) - bounds[1]) <= 12 &&
            Math.Abs((r.right - r.left) * 96.0 / dx - bounds[2]) <= 24 &&
            Math.Abs((r.bottom - r.top) * 96.0 / dy - bounds[3]) <= 24;
    }

    static Rect Box(int left, int top, int right, int bottom) {
        Rect r;
        r.left = left; r.top = top; r.right = right; r.bottom = bottom;
        return r;
    }

    static bool Clip(ref Rect r, Rect to) {
        r = Box(Math.Max(r.left, to.left), Math.Max(r.top, to.top), Math.Min(r.right, to.right), Math.Min(r.bottom, to.bottom));
        return r.right > r.left && r.bottom > r.top;
    }

    static void Cut(Rect o, Rect c, List<Rect> rest) {
        if (c.left >= o.right || c.right <= o.left || c.top >= o.bottom || c.bottom <= o.top) { rest.Add(o); return; }
        if (c.top > o.top) rest.Add(Box(o.left, o.top, o.right, c.top));
        if (c.bottom < o.bottom) rest.Add(Box(o.left, c.bottom, o.right, o.bottom));
        int top = Math.Max(o.top, c.top), bottom = Math.Min(o.bottom, c.bottom);
        if (c.left > o.left) rest.Add(Box(o.left, top, c.left, bottom));
        if (c.right < o.right) rest.Add(Box(c.right, top, o.right, bottom));
    }

    public static bool Hidden(int[] own, int[][] covers) {
        var open = new List<Rect>();
        open.Add(Box(own[0], own[1], own[2], own[3]));
        foreach (var c in covers) {
            var rest = new List<Rect>();
            foreach (var o in open) Cut(o, Box(c[0], c[1], c[2], c[3]), rest);
            open = rest;
        }
        return open.Count == 0;
    }

    static bool Area(IntPtr hwnd, out Rect r) {
        if (!GetWindowRect(hwnd, out r)) return false;
        if (IsZoomed(hwnd)) {
            var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
            if (GetMonitorInfo(MonitorFromWindow(hwnd, 2), ref info)) return Clip(ref r, info.work);
        }
        return r.right > r.left && r.bottom > r.top;
    }

    static bool Occludes(IntPtr hwnd, out Rect r) {
        r = new Rect();
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
        var name = new StringBuilder(64);
        GetClassName(hwnd, name, name.Capacity);
        string cls = name.ToString();
        bool shell = cls == "Shell_TrayWnd";
        int ex = GetWindowLong(hwnd, -20), cloaked;
        if ((ex & 0x20) != 0 || ((ex & 0x80) != 0 && !shell)) return false;
        if ((ex & 0x80000) != 0) {
            uint key, flags;
            byte alpha;
            if (!GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags) ||
                ((flags & 2) != 0 && alpha < 255) || (flags & 1) != 0) return false;
        }
        Rect box;
        if (GetWindowRgnBox(hwnd, out box) == 3) return false;
        if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return false;
        if (GetWindowLong(hwnd, -16) < 0 && !shell && !cls.StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return false;
        return Area(hwnd, out r);
    }

    public static bool Covered(IntPtr hwnd) {
        int cloaked;
        if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
        Rect own;
        if (IsIconic(hwnd) || !Area(hwnd, out own)) return false;
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
        var open = new List<Rect>();
        if (Clip(ref own, Box(left, top, left + GetSystemMetrics(78), top + GetSystemMetrics(79)))) open.Add(own);
        var above = hwnd;
        for (int n = 0; n < 4096 && open.Count > 0 && open.Count < 512; n++) {
            above = GetWindow(above, 3);
            if (above == IntPtr.Zero) return false;
            Rect r;
            if (!Occludes(above, out r)) continue;
            var rest = new List<Rect>();
            foreach (var o in open) Cut(o, r, rest);
            open = rest;
        }
        return open.Count == 0;
    }
}
