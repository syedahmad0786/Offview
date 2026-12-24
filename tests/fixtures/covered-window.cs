using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

sealed class Fixture : NativeWindow, IDisposable {
    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx([In, Out] ulong[] memory);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Edges rect);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr context);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    delegate bool WindowCallback(IntPtr hwnd, IntPtr context);
    [StructLayout(LayoutKind.Sequential)] struct Edges { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dest, ref Point p, ref Size size,
        IntPtr src, ref Point origin, int key, ref uint blend, uint flags);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr hwnd);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("combase.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int WindowsCreateString(string value, int length, out IntPtr str);
    [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr str);
    [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr name, ref Guid iid, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int CreateItem(IntPtr factory, IntPtr hwnd, ref Guid iid, out IntPtr item);

    static int TestWindowSupport(IntPtr hwnd) {
        const string name = "Windows.Graphics.Capture.GraphicsCaptureItem";
        var factoryId = new Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356");
        var itemId = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
        IntPtr str, factory, item;
        Marshal.ThrowExceptionForHR(WindowsCreateString(name, name.Length, out str));
        try { Marshal.ThrowExceptionForHR(RoGetActivationFactory(str, ref factoryId, out factory)); }
        finally { WindowsDeleteString(str); }
        try {
            IntPtr method = Marshal.ReadIntPtr(Marshal.ReadIntPtr(factory), 3 * IntPtr.Size);
            var create = (CreateItem)Marshal.GetDelegateForFunctionPointer(method, typeof(CreateItem));
            int result = create(factory, hwnd, ref itemId, out item);
            if (result == 0) Marshal.Release(item);
            return result;
        } finally { Marshal.Release(factory); }
    }

    static int x;
    static volatile string command;
    static bool activated;
    static bool hosted;
    static Size size;
    readonly bool cover;
    readonly Bitmap canvas;
    readonly Graphics g;
    readonly Font font;

    Fixture(bool cover, string title) {
        this.cover = cover;
        canvas = new Bitmap(size.Width, size.Height);
        g = Graphics.FromImage(canvas);
        font = new Font("Consolas", size.Width > 2000 ? 26 : 16, GraphicsUnit.Pixel);
        CreateHandle(new CreateParams { Caption = title, X = x, Width = size.Width, Height = size.Height,
            Style = unchecked((int)0x80000000), ExStyle = hosted ? 0x080c0000 : 0x08080080 });
        ShowBehind();
        Paint(0, true);
    }

    void ShowBehind() {
        if (!SetWindowPos(Handle, (IntPtr)1, x, 0, size.Width, size.Height, 0x50)) throw new Exception();
    }

    protected override void WndProc(ref Message m) {
        if ((m.Msg == 6 && ((int)m.WParam & 65535) != 0) || m.Msg == 7) activated = true;
        if (m.Msg == 33) { m.Result = (IntPtr)3; return; }
        base.WndProc(ref m);
    }

    void Paint(int tick, bool redraw) {
        if (redraw) {
            g.Clear(cover ? Color.Magenta : Color.FromArgb(20, 25, 32));
            if (!cover) {
                for (int y = 100; y < size.Height - 30; y += 34) {
                    int n = tick + y;
                    g.DrawString(String.Format("PASS  {0:0000}   component-{1:000}  |  rendered {2:000} elements  |  snapshot matched  |  elapsed {3,4} ms",
                        n, n % 213, n * 17 % 124, n * 7 % 1067), font, Brushes.White, 32, y);
                }
            }
        }
        if (!cover) {
            g.FillRectangle(Brushes.Black, 0, 0, size.Width, 80);
            g.DrawString("Offview synthetic window    UPDATE " + tick, font, Brushes.Orange, 32, 24);
        }
        Present();
    }

    // bench-small: what an agent's chat page shows while someone watches it. A 480x270 "stream" changes every tick
    // and a new chat line appears every 20 ticks; the rest of the window stays as it was.
    void PaintSmall(int tick) {
        using (var brush = new SolidBrush(Color.FromArgb(tick * 7 % 256, 80, 160)))
            g.FillRectangle(brush, 1200, 300, 480, 270);
        g.DrawString("LIVE " + tick, font, Brushes.White, 1220, 320);
        if (tick % 20 == 0) {
            int row = tick / 20 % 18;
            g.FillRectangle(Brushes.Black, 32, 700 + row * 34, 1100, 34);
            g.DrawString("viewer" + tick % 97 + ": message " + tick, font, Brushes.White, 32, 700 + row * 34);
        }
        Present();
    }

    void Present() {
        var dc = CreateCompatibleDC(IntPtr.Zero);
        var obj = canvas.GetHbitmap();
        var old = SelectObject(dc, obj);
        var point = new Point(x, 0);
        var origin = new Point();
        uint blend = 0xff0000;
        if (!UpdateLayeredWindow(Handle, IntPtr.Zero, ref point, ref size, dc, ref origin, 0, ref blend, 2)) throw new Exception();
        SelectObject(dc, old);
        DeleteObject(obj);
        DeleteDC(dc);
    }

    public void Dispose() {
        DestroyHandle();
        font.Dispose();
        g.Dispose();
        canvas.Dispose();
    }

    sealed class Plain : NativeWindow {
        public Plain(int left, int top, int width, int height) {
            CreateHandle(new CreateParams { Caption = "Offview cover test", X = left, Y = top, Width = width, Height = height,
                Style = 0x00c00000, ExStyle = 0x08000008 });
            Place(left, top, width, height);
        }
        public void Place(int left, int top, int width, int height) {
            if (!SetWindowPos(Handle, (IntPtr)(-1), left, top, width, height, 0x50)) throw new Exception();
        }
        protected override void WndProc(ref Message m) {
            if (m.Msg == 33) { m.Result = (IntPtr)3; return; }
            if (m.Msg == 20) {
                using (var paint = Graphics.FromHdc(m.WParam)) paint.Clear(Color.FromArgb(70, 70, 76));
                m.Result = (IntPtr)1;
                return;
            }
            base.WndProc(ref m);
        }
    }

    static void Settle() {
        for (int i = 0; i < 8; i++) { Application.DoEvents(); Thread.Sleep(25); }
    }

    static bool Above(IntPtr target, IntPtr cover) {
        for (int n = 0; n < 4096 && target != IntPtr.Zero; n++) {
            target = GetWindow(target, 3);
            if (target == cover) return true;
        }
        return false;
    }

    static int CoverTest() {
        var target = new Plain(40, 0, 400, 300);
        Settle();
        if (WindowBounds.Covered(target.Handle)) return 15;
        var whole = new Plain(40, 0, 400, 300);
        Settle();
        if (!Above(target.Handle, whole.Handle)) return 15;
        if (!WindowBounds.Covered(target.Handle)) return 11;
        whole.Place(60, 0, 400, 300);
        Settle();
        if (WindowBounds.Covered(target.Handle)) return 12;
        var strip = new Plain(20, 0, 60, 400);
        Settle();
        if (!Above(target.Handle, strip.Handle)) return 15;
        if (!WindowBounds.Covered(target.Handle)) return 13;
        whole.DestroyHandle();
        strip.DestroyHandle();
        Settle();
        size = new Size(400, 300);
        x = 40;
        using (var soft = new Fixture(true, "Cover")) {
            if (!SetWindowPos(soft.Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x53)) return 15;
            Settle();
            if (!Above(target.Handle, soft.Handle)) return 15;
            if (WindowBounds.Covered(target.Handle)) return 14;
        }
        ShowWindow(target.Handle, 7);
        Settle();
        if (WindowBounds.Covered(target.Handle)) return 16;
        target.DestroyHandle();
        return 0;
    }

    static long UtcMs() { return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000; }

    static int Hold(string part, int seconds) {
        IntPtr found = IntPtr.Zero;
        int count = 0;
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            if (!IsWindowVisible(window) || IsIconic(window)) return true;
            var text = new StringBuilder(514);
            GetClassName(window, text, text.Capacity);
            if (text.ToString() != "Chrome_WidgetWin_1") return true;
            text.Clear();
            GetWindowText(window, text, text.Capacity);
            if (text.ToString().IndexOf(part, StringComparison.OrdinalIgnoreCase) < 0) return true;
            found = window;
            count++;
            return true;
        }, IntPtr.Zero);
        Edges r;
        if (count != 1 || !GetWindowRect(found, out r)) {
            Console.WriteLine("Browser windows with that title: " + count + ". Exactly one is needed.");
            return 9;
        }
        Console.WriteLine("before " + UtcMs() + " covered=" + WindowBounds.Covered(found));
        var cover = new Plain(r.left, r.top, r.right - r.left, r.bottom - r.top);
        Settle();
        bool seen = Above(found, cover.Handle) && WindowBounds.Covered(found);
        Console.WriteLine("cover up " + UtcMs() + " covered=" + seen);
        var clock = Stopwatch.StartNew();
        while (clock.Elapsed.TotalSeconds < seconds) {
            Application.DoEvents();
            Thread.Sleep(50);
        }
        cover.DestroyHandle();
        Settle();
        Console.WriteLine("cover down " + UtcMs() + " covered=" + WindowBounds.Covered(found));
        return seen ? 0 : 10;
    }

    static int Main(string[] args) {
        try {
            if (args[0] == "--cover" || args[0] == "--hold") {
                if (!SetProcessDpiAwarenessContext((IntPtr)(-4))) return 2;
                return args[0] == "--cover" ? CoverTest() : Hold(args[1], Math.Max(1, Math.Min(120, Int32.Parse(args[2]))));
            }
            if (args[0] == "--bounds") {
                if (!WindowBounds.Hidden(new[] { 0, 0, 100, 100 }, new[] { new[] { 0, 0, 100, 100 } }) ||
                    !WindowBounds.Hidden(new[] { 0, 0, 100, 100 }, new[] { new[] { -5, -5, 60, 200 }, new[] { 50, 0, 100, 40 }, new[] { 55, 30, 300, 100 } }) ||
                    WindowBounds.Hidden(new[] { 0, 0, 100, 100 }, new[] { new[] { 0, 0, 100, 99 } }) ||
                    WindowBounds.Hidden(new[] { 0, 0, 100, 100 }, new[] { new[] { 0, 0, 50, 100 }, new[] { 51, 0, 100, 100 } }) ||
                    WindowBounds.Hidden(new[] { 0, 0, 100, 100 }, new int[0][])) return 8;
                if (WindowBounds.ToDip(2070, 1920, 144, 96) != 2020 ||
                    WindowBounds.ToDip(2285, 2160, 120, 144) != 1540 ||
                    WindowBounds.ToDip(-1795, -1920, 120, 144) != -1436 ||
                    WindowBounds.ToDip(1920, 0, 144, 144) != 1280) return 7;
                Console.WriteLine("DIP origin and covered-area tests passed. Interactive: " + Environment.UserInteractive + ", session: " + Process.GetCurrentProcess().SessionId);
                return 0;
            }
            if (!SetProcessDpiAwarenessContext((IntPtr)(-4))) return 2;
            hosted = args.Length > 1 && args[1] == "--hosted";
            // bench-busy / bench-idle (windows-capture.mjs --bench): a window the size of a maximized laptop browser,
            // repainted in full as fast as it can or painted once
            bool bench = !hosted && args.Length > 1 && args[1].StartsWith("bench-");
            bool large = !hosted && args.Length > 1, busy = large && (args[1] == "busy" || args[1] == "bench-busy");
            bool small = bench && args[1] == "bench-small";
            var memory = new ulong[8];
            memory[0] = 64;
            if (large && (!GlobalMemoryStatusEx(memory) || memory[2] < 3900000000L || memory[4] < 6500000000L)) return 6;
            size = bench ? new Size(2576, 1408) : large ? new Size(3840, 2160) : new Size(800, 450);
            x = hosted ? 32 : GetSystemMetrics(76) - size.Width - 150;
            using (var cover = new Fixture(true, "Cover"))
            using (var target = new Fixture(false, args[0])) {
                new Thread(() => {
                    string line;
                    while ((line = Console.ReadLine()) != null) command = line;
                    command = "stop";
                }) { IsBackground = true }.Start();
                Console.WriteLine(target.Handle.ToInt64() + " " + TestWindowSupport(target.Handle).ToString("x8"));
                int tick = 0, interval = bench ? (busy ? 1 : small ? 33 : Int32.MaxValue) : large && !busy ? 1000 : 200;
                var clock = Stopwatch.StartNew();
                while (clock.Elapsed.TotalSeconds < 80 && command != "stop") {
                    Application.DoEvents();
                    if (large && (!GlobalMemoryStatusEx(memory) || memory[2] < 3000000000L || memory[4] < 5000000000L)) return 6;
                    if (activated) return 3;
                    if (command == "minimize") { ShowWindow(target.Handle, 7); command = null; }
                    if (command == "resume") { ShowWindow(target.Handle, 4); target.ShowBehind(); command = null; }
                    if (command == "resize") {
                        size = new Size(643, 361);
                        cover.ShowBehind();
                        target.ShowBehind();
                        cover.Paint(0, true);
                        command = null;
                    }
                    if (!IsIconic(target.Handle)) {
                        if (GetWindow(target.Handle, 3) != cover.Handle) return 4;
                        if (clock.ElapsedMilliseconds / interval > tick) {
                            tick = (int)(clock.ElapsedMilliseconds / interval);
                            if (small) target.PaintSmall(tick);
                            else target.Paint(tick, busy);
                        }
                    }
                    Thread.Sleep(bench ? 5 : 25);
                }
            }
            return activated ? 3 : 0;
        } catch (Exception) { return 5; }
    }
}
