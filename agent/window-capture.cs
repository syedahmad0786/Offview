using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;

sealed class WindowCapture {
    public sealed class Request {
        public bool optIn { get; set; }
        public bool aside { get; set; }
        public string name { get; set; }
        public string title { get; set; }
        public int pid { get; set; }
        public string hwnd { get; set; }
        public string proof { get; set; }
        public int[] bounds { get; set; }
        public int fps { get; set; }
        public int maxLong { get; set; }
        public int bitrate { get; set; }
        public bool stats { get; set; }
    }

    delegate bool WindowCallback(IntPtr hwnd, IntPtr context);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr context);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int key, out int value, int bytes);

    IntPtr hwnd;
    int owner;
    string app, code;
    readonly Request request;
    WindowCapture(Request request) { this.request = request; }

    // An Aside window: the calling Aside's own top-level window at the requested bounds (WindowOrigin), or nothing.
    bool ResolveAside() {
        if (request.bounds == null) { code = "no_bounds"; return false; }
        long pin = 0;
        if (request.proof != null) {
            if (request.hwnd != "0") { code = "invalid_pin"; return false; }
        } else if (request.hwnd != null && (!Int64.TryParse(request.hwnd, out pin) || pin <= 0)) { code = "invalid_pin"; return false; }
        var browser = WindowOrigin.Caller(Process.GetCurrentProcess().Id, WindowOrigin.Lookup, out code);
        if (code != null) return false;
        return Select(browser.Pid, pin);
    }

    bool Select(int browser, long pin) {
        var found = new List<WindowOrigin.Window>();
        var shell = GetShellWindow();
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            int pid, cloaked;
            if (GetWindowThreadProcessId(window, out pid) == 0 || pid != browser || window == shell) return true;
            if (request.proof != null && !WindowOrigin.Bound(window, browser, request.proof)) return true;
            var text = new StringBuilder(258);
            GetClassName(window, text, text.Capacity);
            found.Add(new WindowOrigin.Window { Hwnd = window.ToInt64(), Pid = pid, Class = text.ToString(),
                Visible = IsWindowVisible(window), Owned = GetWindow(window, 4) != IntPtr.Zero,
                Cloaked = DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0,
                Iconic = IsIconic(window), Bounds = WindowBounds.Matches(window, request.bounds) });
            return true;
        }, IntPtr.Zero);
        WindowOrigin.Window chosen;
        code = WindowOrigin.Pick(found, browser, pin, out chosen);
        if (code != null) return false;
        hwnd = new IntPtr(chosen.Hwnd);
        owner = browser;
        app = WindowOrigin.Browser;
        return true;
    }

    bool Resolve() {
        if (request.aside) return ResolveAside();
        int count = 0;
        var shell = GetShellWindow();
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            int pid, cloaked;
            if (GetWindowThreadProcessId(window, out pid) == 0 || (request.pid != 0 && request.pid != pid) ||
                window == shell || !IsWindowVisible(window) || GetWindow(window, 4) != IntPtr.Zero ||
                (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0)) return true;
            var text = new StringBuilder(514);
            GetClassName(window, text, text.Capacity);
            string cls = text.ToString();
            if (cls == "WorkerW" || cls == "Progman" || cls.StartsWith("Shell_")) return true;
            string process;
            try {
                using (var p = Process.GetProcessById(pid)) process = p.ProcessName;
            } catch (ArgumentException) { return true; }
              catch (InvalidOperationException) { return true; }
              catch (System.ComponentModel.Win32Exception) { return true; }
            if (request.name != null && !String.Equals(request.name, process, StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(request.name, process + ".exe", StringComparison.OrdinalIgnoreCase)) return true;
            if (request.title != null) {
                text.Clear();
                GetWindowText(window, text, text.Capacity);
                if (text.ToString() != request.title) return true;
            }
            if (request.bounds != null && !WindowBounds.Matches(window, request.bounds)) return true;
            hwnd = window;
            owner = pid;
            app = process;
            return ++count < 2;
        }, IntPtr.Zero);
        if (count != 1) code = count == 0 ? "no_match" : "ambiguous";
        return count == 1;
    }

    [ComImport, Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IGraphicsCaptureItemInterop { IntPtr CreateForWindow(IntPtr window, ref Guid iid); }
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr sw, uint flags,
        IntPtr levels, int n, int sdk, out IntPtr dev, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr winrt);

    static IDirect3DDevice NewDevice() {
        IntPtr dev = IntPtr.Zero, context = IntPtr.Zero, dxgi = IntPtr.Zero, winrt = IntPtr.Zero;
        int level;
        try {
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 32, IntPtr.Zero, 0, 7, out dev, out level, out context));
            Guid gi = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(dev, ref gi, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out winrt));
            return (IDirect3DDevice)Marshal.GetObjectForIUnknown(winrt);
        } finally {
            if (winrt != IntPtr.Zero) Marshal.Release(winrt);
            if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
            if (context != IntPtr.Zero) Marshal.Release(context);
            if (dev != IntPtr.Zero) Marshal.Release(dev);
        }
    }

    GraphicsCaptureItem Item() {
        var factory = (IGraphicsCaptureItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        var iid = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
        var raw = factory.CreateForWindow(hwnd, ref iid);
        try { return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(raw); }
        finally { Marshal.Release(raw); }
    }

    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 24 * 1024 * 1024 };
    static void Send(object data) { Console.WriteLine(json.Serialize(data)); }
    static long Now() { return DateTime.UtcNow.Ticks - 621355968000000000L; }
    static readonly long origin = Now() - (long)(Stopwatch.GetTimestamp() * (1e7 / Stopwatch.Frequency));
    readonly ManualResetEvent stopping = new ManualResetEvent(false);
    int outstanding;
    void Commands() {
        try {
            while (Console.ReadLine() == "ack") Interlocked.Decrement(ref outstanding);
        } catch (IOException) {}
        finally { stopping.Set(); }
    }

    static void CheckSize(SizeInt32 size) {
        if (size.Width < 2 || size.Height < 2 || (long)size.Width * size.Height > 16777216)
            throw new ArgumentOutOfRangeException("size");
    }

    sealed class Frames : IDisposable {
        [ComImport, Guid("5b0d3235-4dba-4d44-865e-8f1d0e4fd04d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMemoryBufferByteAccess { void GetBuffer(out IntPtr data, out uint capacity); }
        readonly int width, height;
        public int Width { get { return width; } }
        public int Height { get { return height; } }
        readonly int[] columns;
        readonly H264Encoder encoder;
        struct Pending { public long ts; public int changed; public bool resume; }
        readonly Queue<Pending> pending = new Queue<Pending>();
        readonly Stopwatch waiting = new Stopwatch();
        // Every visible change is sent at the requested rate, a small one (a caret, a typed letter, a streamed word)
        // too: SmallMs keeps no extra hold. A key frame every 150 frames or 10 s, whichever comes first (extension LANE limits).
        const int SmallMs = 0, GopFrames = 150;
        // Only a visible change counts: a channel moving by more than Noise, on at least MinChanged sampled pixels.
        // A re-composited window repeats its picture with low-bit differences that would otherwise look like work.
        const int Noise = 12, MinChanged = 4;
        // Time spent per stage, for the benchmark's stats (milliseconds, summed since the last report).
        public double copyMs, readbackMs, encodeMs;
        public readonly object counts = new object(); // encodeMs and encoded, written by the encoder thread
        public int copied, encoded;
        readonly Stopwatch stage = new Stopwatch();
        byte[] current, previous;
        long start, last, keyAt, held;
        int sinceKey, heldChanged;

        public Frames(SizeInt32 size, Request request) {
            double scale = Math.Min(1, request.maxLong / (double)Math.Max(size.Width, size.Height));
            width = (int)Math.Round(scale * size.Width, MidpointRounding.AwayFromZero) & ~1;
            height = (int)Math.Round(scale * size.Height, MidpointRounding.AwayFromZero) & ~1;
            if (width < 2 || height < 2) throw new ArgumentOutOfRangeException("size");
            current = new byte[width * height * 4];
            previous = new byte[current.Length];
            columns = new int[width];
            for (int i = 0; i < width; i++) columns[i] = (int)((i + 0.5) * size.Width / width);
            encoder = new H264Encoder(width, height, request.fps, request.bitrate);
        }

        unsafe int Copy(Direct3D11CaptureFrame frame) {
            var op = SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface);
            if (op.Status == AsyncStatus.Started) {
                using (var ready = new ManualResetEvent(false)) {
                    op.Completed = delegate { ready.Set(); };
                    ready.WaitOne();
                }
            }
            int changed = 0;
            var timer = Stopwatch.StartNew();
            using (var bitmap = op.GetResults())
            using (var buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Read))
            using (var reference = buffer.CreateReference())
            fixed (byte* output = current, before = previous) {
                IntPtr data;
                uint capacity;
                ((IMemoryBufferByteAccess)reference).GetBuffer(out data, out capacity);
                var plane = buffer.GetPlaneDescription(0);
                int rows = frame.ContentSize.Height;
                if (data == IntPtr.Zero || plane.StartIndex < 0 || plane.Stride < 4 * frame.ContentSize.Width ||
                    plane.StartIndex + (long)plane.Stride * rows > capacity) throw new InvalidOperationException();
                readbackMs += timer.Elapsed.TotalMilliseconds;
                if (width == frame.ContentSize.Width && height == rows) {
                    // same size: whole rows, eight bytes at a time; only differing pairs are looked at
                    int words = width >> 1;
                    for (int y = 0; y < height; y++) {
                        long* src = (long*)((byte*)data + plane.StartIndex + (long)y * plane.Stride);
                        long* was = (long*)(before + (long)y * width * 4);
                        long* to = (long*)(output + (long)y * width * 4);
                        for (int i = 0; i < words; i++) {
                            long a = src[i], b = was[i];
                            to[i] = a;
                            if (a == b) continue;
                            if ((int)a != (int)b && Visible((int)a, (int)b)) changed++;
                            if ((int)(a >> 32) != (int)(b >> 32) && Visible((int)(a >> 32), (int)(b >> 32))) changed++;
                        }
                    }
                    return changed;
                }
                int* dest = (int*)output;
                int* old = (int*)before;
                for (int y = 0; y < height; y++) {
                    int* line = (int*)((byte*)data + plane.StartIndex + (int)((y + 0.5) * rows / height) * plane.Stride);
                    for (int x = 0; x < width; x++) {
                        int pixel = line[columns[x]];
                        int was = *old++;
                        if (pixel != was && Visible(pixel, was)) changed++;
                        *dest++ = pixel;
                    }
                }
            }
            return changed;
        }

        static bool Visible(int a, int b) {
            for (int shift = 0; shift < 24; shift += 8) {
                int d = ((a >> shift) & 255) - ((b >> shift) & 255);
                if (d > Noise || d < -Noise) return true;
            }
            return false;
        }

        public long Write(Direct3D11CaptureFrame frame, long ts, bool resume) {
            stage.Restart();
            int changed = Copy(frame);
            copyMs += stage.Elapsed.TotalMilliseconds;
            copied++;
            if (changed < MinChanged) changed = 0;
            if (!resume && last != 0 && (changed == 0 ? ts - last < 30000 : changed <= 1024 && ts - last < SmallMs)) {
                held = changed == 0 ? 0 : ts;
                heldChanged = changed;
                return 0;
            }
            return Emit(ts, changed, resume);
        }

        public long Flush(long now, bool end) {
            if (held == 0 || (!end && now - last < SmallMs)) return 0;
            return Emit(held, heldChanged, false);
        }

        public void Drain(bool idle = false) {
            if (!idle) held = 0;
            if (idle && Busy()) return;
            Wait();
            lock (pending) if (pending.Count == 0 || (idle && waiting.ElapsedMilliseconds < 500)) return;
            encoder.Drain(Output);
            lock (pending) if (pending.Count != 0) throw new InvalidOperationException("Incomplete encoder drain");
        }

        void Output(byte[] bytes) {
            Pending frame;
            lock (pending) frame = pending.Dequeue();
            if (frame.resume) Send(new { op = "resumed", startedAt = frame.ts });
            Send(new { op = "frame", frame.ts, w = width, h = height, frame.changed, data = Convert.ToBase64String(bytes) });
            lock (pending) waiting.Restart();
        }

        // The encoder runs on its own thread, one frame at a time, while this one reads back and compares the next
        // picture: the frame being encoded is the previous picture, which the comparison only reads.
        readonly object gate = new object();
        Thread worker;
        Action job;
        Exception failed;
        bool working, closing;
        bool Busy() { lock (gate) return working; }
        void Wait() {
            lock (gate) while (working) Monitor.Wait(gate);
            if (failed != null) throw new InvalidOperationException("Encoder failed", failed);
        }
        void Run(Action next) {
            Wait();
            if (worker == null) {
                worker = new Thread(Work) { IsBackground = true };
                worker.Start();
            }
            lock (gate) { job = next; working = true; Monitor.PulseAll(gate); }
        }
        void Work() {
            for (;;) {
                Action next;
                lock (gate) {
                    while (job == null && !closing) Monitor.Wait(gate);
                    if (job == null) return;
                    next = job;
                    job = null;
                }
                try { next(); } catch (Exception e) { failed = e; }
                lock (gate) { working = false; Monitor.PulseAll(gate); }
            }
        }

        long Emit(long ts, int changed, bool resume) {
            held = 0;
            if (last == 0) start = ts;
            bool key = resume || last == 0 || ts - keyAt >= 10000 || sinceKey >= GopFrames;
            Wait();
            lock (pending) {
                if (pending.Count == 0) waiting.Restart();
                pending.Enqueue(new Pending{ts = ts, changed = changed, resume = resume});
            }
            byte[] picture = current;
            long ticks = (ts - start) * 10000;
            bool forced = key;
            Run(delegate {
                var clock = Stopwatch.StartNew();
                encoder.Encode(picture, ticks, forced, Output);
                lock (counts) {
                    encodeMs += clock.Elapsed.TotalMilliseconds;
                    encoded++;
                }
            });
            if (key) { keyAt = ts; sinceKey = 0; }
            sinceKey++;
            last = ts;
            var swap = previous;
            previous = current;
            current = swap;
            return ts;
        }
        public void Dispose() {
            try { lock (gate) while (working) Monitor.Wait(gate); } finally {
                lock (gate) { closing = true; Monitor.PulseAll(gate); }
                if (worker != null) worker.Join(2000);
                encoder.Dispose();
            }
        }
    }

    bool Owned() {
        int pid;
        return GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner && IsWindowVisible(hwnd);
    }

    string Capture() {
        if (!Resolve()) return "unavailable";
        if (!Owned()) { code = "window_gone"; return "unavailable"; }
        var started = new { op = "started", hwnd = hwnd.ToInt64().ToString(), app };
        bool gap = IsIconic(hwnd);
        if (request.proof != null && (gap || !WindowOrigin.Bound(hwnd, owner, request.proof))) { code = "parent_lost"; return "unavailable"; }
        long gapAt = 0;
        if (gap) {
            Send(started);
            gapAt = Now() / 10000;
            Send(new { op = "gap", reason = "minimized", startedAt = gapAt });
            while (IsIconic(hwnd)) {
                if (stopping.WaitOne(100)) return "stopped";
                if (!Owned()) return "closed";
            }
        }
        var item = Item();
        var size = item.Size;
        CheckSize(size);
        if (!Owned() || stopping.WaitOne(0)) return "closed";
        using (var device = NewDevice())
        using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size))
        using (var session = pool.CreateCaptureSession(item)) {
            session.IsCursorCaptureEnabled = false;
            if (request.proof != null && !WindowOrigin.Bound(hwnd, owner, request.proof)) { code = "parent_lost"; return "unavailable"; }
            session.StartCapture();
            if (!gap) Send(started);
            long last = 0, next = 0, coverNext = 0;
            bool covered = false;
            var clock = Stopwatch.StartNew();
            Frames frames = null;
            string result = "stopped";
            try {
                long interval = 1000 / request.fps, statsAt = 5000, statsFrom = 0;
                int arrived = 0, ackWaits = 0;
                while (!stopping.WaitOne(4)) {
                    if (!Owned()) { result = "closed"; break; }
                    if (clock.ElapsedMilliseconds >= coverNext) {
                        coverNext = clock.ElapsedMilliseconds + 500;
                        if (WindowBounds.Covered(hwnd) != covered) {
                            covered = !covered;
                            Send(new { op = "cover", covered, at = Now() / 10000 });
                        }
                    }
                    if (IsIconic(hwnd)) {
                        if (!gap) {
                            if (frames != null) {
                                if (Volatile.Read(ref outstanding) < 4 && frames.Flush(0, true) != 0) Interlocked.Increment(ref outstanding);
                                frames.Drain();
                            }
                            gap = true;
                            gapAt = Now() / 10000;
                            Send(new { op = "gap", reason = "minimized", startedAt = gapAt });
                        }
                        stopping.WaitOne(100);
                        continue;
                    }
                    if (frames != null) frames.Drain(true);
                    if (request.stats && clock.ElapsedMilliseconds >= statsAt) {
                        double span = clock.ElapsedMilliseconds - statsFrom, encodeSum = 0;
                        int sent = 0, copied = 0;
                        double copySum = 0, readbackSum = 0;
                        if (frames != null) {
                            lock (frames.counts) {
                                encodeSum = frames.encodeMs; sent = frames.encoded;
                                frames.encodeMs = 0; frames.encoded = 0;
                            }
                            copySum = frames.copyMs; readbackSum = frames.readbackMs; copied = frames.copied;
                            frames.copyMs = frames.readbackMs = 0; frames.copied = 0;
                        }
                        Send(new { op = "stats", ms = (long)span, arrived, ackWaits, sent,
                            copyMs = copied == 0 ? 0 : Math.Round(copySum / copied, 2),
                            readbackMs = copied == 0 ? 0 : Math.Round(readbackSum / copied, 2),
                            encodeMs = sent == 0 ? 0 : Math.Round(encodeSum / sent, 2),
                            w = frames == null ? 0 : frames.Width, h = frames == null ? 0 : frames.Height });
                        arrived = ackWaits = 0;
                        statsFrom = clock.ElapsedMilliseconds;
                        statsAt = statsFrom + 5000;
                    }
                    if (clock.ElapsedMilliseconds < next) continue;
                    if (Volatile.Read(ref outstanding) >= 4) { ackWaits++; continue; }
                    // a fixed schedule, so the timer's coarse ticks do not pull the rate below the request
                    next = Math.Max(next + interval, clock.ElapsedMilliseconds - interval);
                    using (var frame = pool.TryGetNextFrame()) {
                        if (frame == null) {
                            long late = frames == null ? 0 : frames.Flush(Now() / 10000, false);
                            if (late != 0) {
                                Interlocked.Increment(ref outstanding);
                                last = late;
                            }
                            continue;
                        }
                        arrived++;
                        var content = frame.ContentSize;
                        if (content.Width < 2 || content.Height < 2) continue;
                        if (content.Width != size.Width || content.Height != size.Height) {
                            CheckSize(content);
                            if (frames != null) { frames.Drain(); frames.Dispose(); }
                            frames = null;
                            size = content;
                        } else {
                            long ts = (origin + frame.SystemRelativeTime.Ticks) / 10000;
                            if (ts <= last || ts < gapAt || stopping.WaitOne(0)) continue;
                            if (frames == null) frames = new Frames(size, request);
                            if (frames.Write(frame, ts, gap) != 0) {
                                Interlocked.Increment(ref outstanding);
                                last = ts;
                                gap = false;
                            }
                            continue;
                        }
                    }
                    pool.Recreate(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size);
                }
                if (frames != null && !gap && Volatile.Read(ref outstanding) < 4) frames.Flush(0, true);
                if (frames != null) frames.Drain();
            } finally { if (frames != null) frames.Dispose(); }
            return result;
        }
    }

    static int Main(string[] args) {
        bool probe = args.Length == 1 && args[0] == "--probe";
        if (args.Length == 1 && args[0] == "--origin") {
            string code;
            WindowOrigin.Caller(Process.GetCurrentProcess().Id, WindowOrigin.Lookup, out code);
            Console.WriteLine(json.Serialize(new { origin = code == null ? "aside" : code == "origin_not_aside" ? "other" : "unknown" }));
            return 0;
        }
        try {
            SetProcessDpiAwarenessContext((IntPtr)(-4));
            if (probe) {
                if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0 || !GraphicsCaptureSession.IsSupported()) return 2;
                using (NewDevice())
                using (new H264Encoder(640, 480, 5, 900000)) return 0;
            }
            Console.SetIn(new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)));
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            if (args.Length == 2 && args[0] == "--bind") {
                string code;
                long handle;
                var browser = WindowOrigin.Caller(Process.GetCurrentProcess().Id, WindowOrigin.Lookup, out code);
                if (code != null || !Int64.TryParse(args[1], out handle) || handle <= 0) return 1;
                return WindowOrigin.Bind(new IntPtr(handle), browser.Pid, delegate(string proof) {
                    Send(new { proof });
                    var done = new ManualResetEvent(false);
                    new Thread(delegate() { Console.ReadLine(); done.Set(); }) { IsBackground = true }.Start();
                    done.WaitOne(15000);
                }) ? 0 : 1;
            }
            var request = json.Deserialize<Request>(Console.ReadLine());
            if (request == null || !request.optIn || (!request.aside && request.pid <= 0 && String.IsNullOrEmpty(request.name) && String.IsNullOrEmpty(request.title))) return 1;
            var stream = new WindowCapture(request);
            new Thread(stream.Commands) { IsBackground = true }.Start();
            var reason = stream.Capture();
            if (stream.code != null) Send(new { op = "ended", reason, code = stream.code });
            else Send(new { op = "ended", reason });
            return 0;
        } catch (Exception error) {
            if (probe) return 2;
            try { Send(new { op = "ended", reason = "error", code = "capture_" + error.HResult.ToString("x8") }); } catch (Exception) {}
            return 1;
        }
    }
}
