using System;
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
        public int[] bounds { get; set; }
        public int fps { get; set; }
        public int maxLong { get; set; }
        public int bitrate { get; set; }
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
    string app;
    readonly Request request;
    WindowCapture(Request request) { this.request = request; }

    bool Resolve() {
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
            if (cls == "WorkerW" || cls == "Progman" || cls.StartsWith("Shell_") ||
                (request.aside && cls != "Chrome_WidgetWin_1")) return true;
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
        return count == 1;
    }

    [ComImport, Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IGraphicsCaptureItemInterop { IntPtr CreateForWindow(IntPtr window, ref Guid iid); }
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr sw, uint flags,
        IntPtr levels, int n, int sdk, out IntPtr dev, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr winrt);

    static IDirect3DDevice NewDevice() {
        IntPtr dev, context, dxgi, winrt;
        int level;
        Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 32, IntPtr.Zero, 0, 7, out dev, out level, out context));
        Guid gi = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(dev, ref gi, out dxgi));
        Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out winrt));
        var d = (IDirect3DDevice)Marshal.GetObjectForIUnknown(winrt);
        Marshal.Release(winrt);
        Marshal.Release(dxgi);
        Marshal.Release(context);
        Marshal.Release(dev);
        return d;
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
        readonly int[] columns;
        readonly H264Encoder encoder;
        byte[] current, previous;
        long start, last, keyAt, held;
        int sinceKey, heldChanged;

        public Frames(SizeInt32 size, Request request) {
            double scale = Math.Min(1, request.maxLong / (double)Math.Max(size.Width, size.Height));
            width = (int)Math.Round(scale * size.Width, MidpointRounding.AwayFromZero) & ~1;
            height = (int)Math.Round(scale * size.Height, MidpointRounding.AwayFromZero) & ~1;
            if (width < 2 || height < 2) throw new ArgumentOutOfRangeException("size");
            encoder = new H264Encoder(width, height, request.fps, request.bitrate);
            current = new byte[width * height * 4];
            previous = new byte[current.Length];
            columns = new int[width];
            for (int i = 0; i < width; i++) columns[i] = (int)((i + 0.5) * size.Width / width);
        }

        unsafe int Copy(Direct3D11CaptureFrame frame) {
            var op = SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface);
            while (op.Status == AsyncStatus.Started) Thread.Sleep(1);
            int changed = 0;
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
                int* dest = (int*)output;
                int* old = (int*)before;
                for (int y = 0; y < height; y++) {
                    int* line = (int*)((byte*)data + plane.StartIndex + (int)((y + 0.5) * rows / height) * plane.Stride);
                    for (int x = 0; x < width; x++) {
                        int pixel = line[columns[x]];
                        if (pixel != *old++) changed++;
                        *dest++ = pixel;
                    }
                }
            }
            return changed;
        }

        public long Write(Direct3D11CaptureFrame frame, long ts, bool resume) {
            int changed = Copy(frame);
            if (!resume && last != 0 && (changed == 0 ? ts - last < 30000 : changed <= 1024 && ts - last < 500)) {
                held = changed == 0 ? 0 : ts;
                heldChanged = changed;
                return 0;
            }
            return Emit(ts, changed, resume);
        }

        public long Flush(long now, bool end) {
            if (held == 0 || (!end && now - last < 500)) return 0;
            return Emit(held, heldChanged, false);
        }

        public void Drop() { held = 0; }

        long Emit(long ts, int changed, bool resume) {
            held = 0;
            if (last == 0) start = ts;
            bool key = resume || last == 0 || ts - keyAt >= 10000 || sinceKey >= 60;
            byte[] bytes = encoder.Encode(current, (ts - start) * 10000, key);
            if (key) { keyAt = ts; sinceKey = 0; }
            sinceKey++;
            if (resume) Send(new { op = "resumed", startedAt = ts });
            Send(new { op = "frame", ts, w = width, h = height, changed, data = Convert.ToBase64String(bytes) });
            last = ts;
            var swap = previous;
            previous = current;
            current = swap;
            return ts;
        }
        public void Dispose() { encoder.Dispose(); }
    }

    bool Owned() {
        int pid;
        return GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner && IsWindowVisible(hwnd);
    }

    string Capture() {
        if (!Resolve() || !Owned()) return "unavailable";
        var started = new { op = "started", hwnd = hwnd.ToInt64().ToString(), app };
        bool gap = IsIconic(hwnd);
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
            session.StartCapture();
            if (!gap) Send(started);
            long last = 0, next = 0, coverNext = 0;
            bool covered = false;
            var clock = Stopwatch.StartNew();
            Frames frames = null;
            string result = "stopped";
            try {
                while (!stopping.WaitOne(15)) {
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
                                frames.Drop();
                            }
                            gap = true;
                            gapAt = Now() / 10000;
                            Send(new { op = "gap", reason = "minimized", startedAt = gapAt });
                        }
                        stopping.WaitOne(100);
                        continue;
                    }
                    if (clock.ElapsedMilliseconds < next || Volatile.Read(ref outstanding) >= 4) continue;
                    next = clock.ElapsedMilliseconds + 1000 / request.fps;
                    using (var frame = pool.TryGetNextFrame()) {
                        if (frame == null) {
                            long late = frames == null ? 0 : frames.Flush(Now() / 10000, false);
                            if (late != 0) {
                                Interlocked.Increment(ref outstanding);
                                last = late;
                            }
                            continue;
                        }
                        var content = frame.ContentSize;
                        if (content.Width < 2 || content.Height < 2) continue;
                        if (content.Width != size.Width || content.Height != size.Height) {
                            CheckSize(content);
                            if (frames != null) frames.Dispose();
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
            } finally { if (frames != null) frames.Dispose(); }
            return result;
        }
    }

    static int Main(string[] args) {
        bool probe = args.Length == 1 && args[0] == "--probe";
        try {
            SetProcessDpiAwarenessContext((IntPtr)(-4));
            if (probe) {
                if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0 || !GraphicsCaptureSession.IsSupported()) return 2;
                using (NewDevice())
                using (new H264Encoder(640, 480, 5, 900000)) return 0;
            }
            Console.SetIn(new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)));
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            var request = json.Deserialize<Request>(Console.ReadLine());
            if (request == null || !request.optIn || (request.pid <= 0 && String.IsNullOrEmpty(request.name) && String.IsNullOrEmpty(request.title))) return 1;
            var stream = new WindowCapture(request);
            new Thread(stream.Commands) { IsBackground = true }.Start();
            Send(new { op = "ended", reason = stream.Capture() });
            return 0;
        } catch (Exception error) {
            if (probe) return 2;
            try { Send(new { op = "ended", reason = "error", code = "capture_" + error.HResult.ToString("x8") }); } catch (Exception) {}
            return 1;
        }
    }
}
